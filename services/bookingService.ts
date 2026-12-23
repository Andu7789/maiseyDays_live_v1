import { createClient } from "@supabase/supabase-js";
import { Appointment, AvailabilitySlot, OralCareEntry, WeeklyTemplate } from "../types";
import { ALL_LOCATIONS, DEPOSIT_PER_DOG, EMAIL_CUSTOMER_REPLY_TO, EMAIL_ENDPOINT, LOCATIONS, SERVICES, SUPABASE_URL, SUPABASE_ANON_KEY, STANDARD_HOURS, SLOT_TIMES, SLOT_DURATION_MINUTES, BOOKABLE_WEEKDAYS, getLocationSlotTimes, isLocationClosed } from "../constants";
import { getServiceNameSync } from "./serviceCatalogService";
import { logBookingNote } from "./bookingHistoryService";
import { getFirstName } from "./names";

// Validation for the user's convenience
if (SUPABASE_ANON_KEY && !SUPABASE_ANON_KEY.startsWith("eyJ")) {
  console.warn("⚠️ MAISEY DAYS @ DIRTY DAWG: The SUPABASE_ANON_KEY in constants.tsx does not look like a standard Supabase key. It should start with 'eyJ'. Please double-check your dashboard.");
}

// Initialize Supabase Client
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

export const invokeEdgeFunction = async (functionName: string, payload: Record<string, unknown>) => {
  try {
    const response = await fetch(`${SUPABASE_URL}/functions/v1/${functionName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify(payload),
    });

    const responseText = await response.text();
    let responseJson: any = {};
    try {
      responseJson = responseText ? JSON.parse(responseText) : {};
    } catch {
      responseJson = { raw: responseText };
    }

    if (!response.ok) {
      const details = responseJson?.error || responseJson?.message || responseText || `Edge function ${functionName} failed`;
      throw new Error(details);
    }

    return responseJson;
  } catch (error: any) {
    const message = String(error?.message || "").toLowerCase();
    if (message.includes("failed to fetch") || message.includes("network") || message.includes("fetch")) {
      throw new Error(`Could not reach SMS service (${functionName}). Check that the function is deployed and reachable in Supabase.`);
    }
    throw error;
  }
};

// Admin Authentication
export const signInAdmin = async (email: string, password: string) => {
  console.log("Attempting login with:", email);
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password: password,
  });
  if (error) {
    console.error("Login error:", error);
    throw error;
  }
  console.log("Login successful:", data);
  return data;
};

export const signOutAdmin = async () => {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
};

export const getCurrentUser = async () => {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user;
};

export const checkAuthStatus = () => {
  return supabase.auth.onAuthStateChange((event, session) => {
    return { event, session };
  });
};

// ============================================================
// TWO-FACTOR AUTHENTICATION (TOTP via an authenticator app)
// ============================================================

/** Where this session currently stands vs. where it needs to be. */
export const getMfaAssuranceLevel = async () => {
  const { data, error } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw error;
  return data; // { currentLevel: 'aal1' | 'aal2', nextLevel, currentAuthenticationMethods }
};

export const listMfaFactors = async () => {
  const { data, error } = await supabase.auth.mfa.listFactors();
  if (error) throw error;
  return data; // { all, totp: [...], phone: [...] }
};

/** Starts enrolling a new authenticator-app factor. Returns the QR code + secret to show the admin. */
export const enrollMfaTotp = async () => {
  const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp" });
  if (error) throw error;
  return data; // { id, totp: { qr_code, secret, uri } }
};

/**
 * Verifies a 6-digit code for a factor. Used both to confirm a fresh enrollment
 * (the first successful verify activates the factor) and to complete a normal
 * login's second step.
 */
export const verifyMfaCode = async (factorId: string, code: string) => {
  const { data, error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: code.trim() });
  if (error) throw error;
  return data;
};

export const unenrollMfaFactor = async (factorId: string) => {
  const { error } = await supabase.auth.mfa.unenroll({ factorId });
  if (error) throw error;
};

const BOOKING_PHOTO_BUCKET = "booking-photos";
const PAYMENT_HOLD_MINUTES = 35; // how long an unpaid web request holds its slot
const sanitizeForPath = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-_]/g, "")
    .slice(0, 40);

const uploadBookingPhoto = async (appointment: Appointment, photo: File) => {
  const safeDog = sanitizeForPath(appointment.dogname || "dog");
  const safeOwner = sanitizeForPath(appointment.ownername || "owner");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileExt = photo.name.split(".").pop() || "jpg";
  const filePath = `${safeDog}-${safeOwner}-${timestamp}.${fileExt}`;

  const uploadResult = await supabase.storage.from(BOOKING_PHOTO_BUCKET).upload(filePath, photo, {
    cacheControl: "3600",
    upsert: false,
    contentType: photo.type || "image/jpeg",
  });

  if (uploadResult.error) {
    throw new Error(uploadResult.error.message);
  }

  const signedUrlResult = await supabase.storage.from(BOOKING_PHOTO_BUCKET).createSignedUrl(filePath, 60 * 60 * 24 * 30);
  if (!signedUrlResult.error && signedUrlResult.data?.signedUrl) {
    return signedUrlResult.data.signedUrl;
  }

  const publicUrlResult = supabase.storage.from(BOOKING_PHOTO_BUCKET).getPublicUrl(filePath);
  if (publicUrlResult.data?.publicUrl) {
    return publicUrlResult.data.publicUrl;
  }

  throw new Error("Unable to generate photo URL.");
};

export type BookingPhotoType = "before" | "after" | "other";

export interface BookingPhoto {
  id: string;
  appointment_id: string;
  storage_path: string;
  photo_type: BookingPhotoType;
  caption: string | null;
  created_at: string;
  url: string;
}

/** Uploads a before/after/other photo for a booking and records it against that booking. */
export const addBookingPhoto = async (appointmentId: string, photo: File, photoType: BookingPhotoType, caption?: string) => {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileExt = photo.name.split(".").pop() || "jpg";
  const filePath = `admin/${appointmentId}/${timestamp}.${fileExt}`;

  const uploadResult = await supabase.storage.from(BOOKING_PHOTO_BUCKET).upload(filePath, photo, {
    cacheControl: "3600",
    upsert: false,
    contentType: photo.type || "image/jpeg",
  });
  if (uploadResult.error) throw new Error(uploadResult.error.message);

  const { error } = await supabase.from("booking_photos").insert([{ appointment_id: appointmentId, storage_path: filePath, photo_type: photoType, caption: caption || null }]);
  if (error) throw new Error(error.message);
};

/** Lists a booking's photos with a freshly-generated view link each time (never goes dead). */
export const getBookingPhotos = async (appointmentId: string): Promise<BookingPhoto[]> => {
  const { data, error } = await supabase.from("booking_photos").select("*").eq("appointment_id", appointmentId).order("created_at", { ascending: true });
  if (error) throw new Error(error.message);

  return Promise.all(
    (data || []).map(async (row: any) => {
      const signed = await supabase.storage.from(BOOKING_PHOTO_BUCKET).createSignedUrl(row.storage_path, 60 * 60);
      let url = signed.data?.signedUrl || "";
      if (!url) {
        url = supabase.storage.from(BOOKING_PHOTO_BUCKET).getPublicUrl(row.storage_path).data?.publicUrl || "";
      }
      return { ...row, url };
    }),
  );
};

export const deleteBookingPhoto = async (photo: BookingPhoto) => {
  await supabase.storage.from(BOOKING_PHOTO_BUCKET).remove([photo.storage_path]);
  const { error } = await supabase.from("booking_photos").delete().eq("id", photo.id);
  if (error) throw new Error(error.message);
};

const normalizeLocationId = (rawValue: unknown) => {
  const value = String(rawValue || "").trim();
  if (!value) return LOCATIONS[0].id;

  const direct = LOCATIONS.find((location) => location.id.toLowerCase() === value.toLowerCase());
  if (direct) return direct.id;

  const byName = LOCATIONS.find((location) => location.name.toLowerCase() === value.toLowerCase());
  if (byName) return byName.id;

  const byContains = LOCATIONS.find((location) => value.toLowerCase().includes(location.id.toLowerCase()) || value.toLowerCase().includes(location.name.toLowerCase()));
  if (byContains) return byContains.id;

  return LOCATIONS[0].id;
};

export const getAppointments = async (): Promise<Appointment[]> => {
  try {
    const { data, error } = await supabase.from("appointments").select("*");
    if (error) throw error;
    // Web requests still at the Stripe checkout aren't real bookings yet.
    const normalized = (data || []).filter((row: any) => row.booking_status !== "awaiting_payment").map((row: any) => ({
      ...row,
      locationid: normalizeLocationId(row.locationid || row.locationId || row.location_id || row.location || row.branch),
      serviceid: row.serviceid || row.serviceId || row.service_id || SERVICES[0].id,
      requested_time_preference: row.requested_time_preference || row.requestedTimePreference || row.time || "",
      is_confirmed: row.is_confirmed ?? row.isConfirmed ?? row.status === "confirmed",
      booking_source: row.booking_source || row.bookingSource || "web",
      calendar_event_id: row.calendar_event_id || null,
      calendar_sync_status: row.calendar_sync_status || "not_synced",
      calendar_last_synced_at: row.calendar_last_synced_at || null,
      calendar_last_error: row.calendar_last_error || null,
      number_of_dogs: Number(row.number_of_dogs) || 1,
      actual_price: row.actual_price === null || row.actual_price === undefined ? null : Number(row.actual_price),
    }));
    return normalized;
  } catch (err) {
    console.error("Fetch Appointments Failed:", err);
    return [];
  }
};

const ENHANCED_BOOKING_COLUMNS = ["requested_time_preference", "confirmed_date", "confirmed_time", "confirmed_duration_minutes", "is_confirmed", "confirmed_at", "confirmation_sent_at", "booking_source", "calendar_event_id", "calendar_sync_status", "calendar_last_synced_at", "calendar_last_error", "number_of_dogs", "actual_price", "payment_method", "rebook_contacted_at", "rebook_closed_at"];

const isSchemaColumnCacheError = (error: any) => {
  const message = String(error?.message || "").toLowerCase();
  return message.includes("schema cache") || message.includes("could not find the '");
};

const stripEnhancedBookingColumns = (payload: Record<string, unknown>) => {
  const fallback = { ...payload };
  ENHANCED_BOOKING_COLUMNS.forEach((column) => {
    delete fallback[column];
  });
  return fallback;
};

/**
 * Every booking (web or manual) used to leave the shared `customers` table
 * untouched, so a brand-new contact's booking would never show up when
 * searching the Customer Database — only "+ Add Customer" or the intake
 * flow created a customer row. This finds (by email, else phone) or creates
 * a matching customer and links the new appointment to it. Best-effort: any
 * failure here is logged, not thrown, since the appointment itself already
 * saved successfully.
 */
const ensureCustomerForAppointment = async (app: Appointment, appointmentId: string) => {
  const email = (app.email || "").trim().toLowerCase();
  const phone = (app.phone || "").trim();
  if (!email && !phone) return;
  try {
    // Match against ALL customers, including soft-deleted ones — the email unique
    // index doesn't exempt deleted rows, so missing this would try to insert a
    // duplicate and fail. If the match is soft-deleted, restore it: a new booking
    // means they're an active customer again.
    let customer: { id: string; deleted_at: string | null } | undefined;
    if (email) {
      const { data } = await supabase.from("md_customers").select("id, deleted_at").ilike("email", email).limit(1);
      customer = data?.[0];
    }
    if (!customer && phone) {
      const { data } = await supabase.from("md_customers").select("id, deleted_at").eq("phone", phone).limit(1);
      customer = data?.[0];
    }
    let customerId = customer?.id;
    if (customer?.deleted_at) {
      await supabase.from("md_customers").update({ deleted_at: null }).eq("id", customer.id);
    }
    if (!customerId) {
      const payload: Record<string, unknown> = { ownername: app.ownername, source: app.booking_source === "manual" ? "manual" : "web" };
      if (email) payload.email = email;
      if (phone) payload.phone = phone;
      const { data: created, error: createErr } = await supabase.from("md_customers").insert([payload]).select();
      if (createErr) {
        console.error("Could not auto-create customer for new booking:", createErr);
        return;
      }
      customerId = created?.[0]?.id;
    }
    if (customerId) {
      await supabase.from("appointments").update({ customer_id: customerId }).eq("id", appointmentId);
    }
  } catch (err) {
    console.error("ensureCustomerForAppointment failed:", err);
  }
};

export const saveAppointment = async (app: Appointment) => {
  // Remove phone if empty to avoid DB schema errors
  const appointmentData: any = { ...app };
  appointmentData.requested_time_preference = app.requested_time_preference || app.time || null;
  appointmentData.confirmed_date = app.confirmed_date ?? null;
  appointmentData.confirmed_time = app.confirmed_time ?? null;
  appointmentData.confirmed_duration_minutes = app.confirmed_duration_minutes ?? null;
  appointmentData.is_confirmed = app.is_confirmed ?? false;
  appointmentData.confirmed_at = app.confirmed_at ?? null;
  appointmentData.confirmation_sent_at = app.confirmation_sent_at ?? null;
  appointmentData.booking_source = app.booking_source || "web";
  appointmentData.number_of_dogs = app.number_of_dogs || 1;
  // The DB column used to default to 'confirmed', silently marking every new
  // web request as confirmed. Always set it explicitly so a plain request stays pending.
  appointmentData.booking_status = app.booking_status || app.status || "pending";
  if (!appointmentData.phone) {
    delete appointmentData.phone;
  }
  const { data, error } = await supabase.from("appointments").insert([appointmentData]).select();
  if (!error) {
    if (!app.customer_id && data?.[0]?.id) await ensureCustomerForAppointment(app, data[0].id);
    return data;
  }

  if (isSchemaColumnCacheError(error)) {
    const fallbackPayload = stripEnhancedBookingColumns(appointmentData);
    const fallbackResult = await supabase.from("appointments").insert([fallbackPayload]).select();
    if (!fallbackResult.error) {
      console.warn("Inserted appointment using legacy schema fallback.");
      if (!app.customer_id && fallbackResult.data?.[0]?.id) await ensureCustomerForAppointment(app, fallbackResult.data[0].id);
      return fallbackResult.data;
    }
    console.error("Supabase Save Fallback Error:", fallbackResult.error);
    await logBookingNote("save_failed", app, { operation: "create", error: fallbackResult.error.message });
    throw new Error(`Database Error: ${fallbackResult.error.message}`);
  }

  console.error("Supabase Save Error:", error);
  await logBookingNote("save_failed", app, { operation: "create", error: error.message });
  throw new Error(`Database Error: ${error.message}`);
};

// A failed change only carries the edited fields, so pull the booking's names in for searching.
const logFailedChange = async (id: string, operation: "update" | "delete", attempted: Record<string, unknown>, message: string) => {
  let current: Record<string, unknown> = {};
  try {
    const { data } = await supabase.from("appointments").select("*").eq("id", id).maybeSingle();
    current = data || {};
  } catch {
    // Still record the failure without the names.
  }
  await logBookingNote("save_failed", { ...current, ...attempted, id } as Partial<Appointment>, { operation, error: message, attempted });
};

export const createManualAppointment = async (app: Appointment) => {
  return saveAppointment({
    ...app,
    booking_source: "manual",
    requested_time_preference: app.requested_time_preference || app.time || "",
    status: app.status || "pending",
  });
};

/** Rachel's own diary entries (dentist, school run) use this service id so they hold the time without being customer bookings. */
export const PERSONAL_SERVICE_ID = "personal";

export const isPersonalAppointment = (apt: Pick<Appointment, "serviceid">) => apt.serviceid === PERSONAL_SERVICE_ID;

/** Blocks diary time for a personal appointment. Works on closed days too, and never creates a customer, deposit or notification. */
export const createPersonalAppointment = async (entry: { title: string; locationid: string; date: string; time: string; durationMinutes: number; notes?: string }) => {
  return saveAppointment({
    ownername: "Personal",
    email: "",
    phone: "",
    dogname: entry.title,
    dogbreed: "",
    serviceid: PERSONAL_SERVICE_ID,
    locationid: entry.locationid,
    date: entry.date,
    time: entry.time,
    requested_time_preference: entry.time,
    confirmed_date: entry.date,
    confirmed_time: entry.time,
    confirmed_duration_minutes: entry.durationMinutes,
    notes: entry.notes || "",
    number_of_dogs: 1,
    status: "confirmed",
    booking_status: "confirmed",
    booking_source: "manual",
    is_confirmed: false,
    deposit_paid: false,
    deposit_amount: 0,
  } as Appointment);
};

export const updateAppointment = async (id: string, updates: Partial<Appointment>) => {
  const payload: Record<string, unknown> = { ...updates };
  if (Object.prototype.hasOwnProperty.call(payload, "requested_time_preference") === false && updates.time) {
    payload.requested_time_preference = updates.time;
  }

  const { data, error } = await supabase.from("appointments").update(payload).eq("id", id).select();
  if (!error) return data;

  if (isSchemaColumnCacheError(error)) {
    const fallbackPayload = stripEnhancedBookingColumns(payload);
    const fallbackResult = await supabase.from("appointments").update(fallbackPayload).eq("id", id).select();
    if (!fallbackResult.error) {
      console.warn("Updated appointment using legacy schema fallback.");
      return fallbackResult.data;
    }
    console.error("Supabase Update Fallback Error:", fallbackResult.error);
    await logFailedChange(id, "update", payload, fallbackResult.error.message);
    throw new Error(`Database Error: ${fallbackResult.error.message}`);
  }

  console.error("Supabase Update Error:", error);
  await logFailedChange(id, "update", payload, error.message);
  throw new Error(`Database Error: ${error.message}`);
};

export const deleteAppointment = async (id: string) => {
  const { error } = await supabase.from("appointments").delete().eq("id", id);
  if (error) {
    console.error("Supabase Delete Error:", error);
    await logFailedChange(id, "delete", {}, error.message);
    throw new Error(`Database Error: ${error.message}`);
  }
};

const formatHumanDate = (dateStr: string) => {
  if (!dateStr) return "TBC";
  const date = new Date(`${dateStr}T00:00:00`);
  return date.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
};

const getLocationName = (locationId: string) => LOCATIONS.find((loc) => loc.id === locationId)?.name || locationId;
const getServiceName = (serviceId: string) => getServiceNameSync(serviceId);

// Starting/estimate prices per service (the "From £X" advertised price) — used
// as a fallback for revenue reporting until the groomer records what was
// actually charged (matting, multi-dog and breed surcharges all vary the real price).
const SERVICE_BASE_PRICE: Record<string, number> = {
  "full-groom": 35,
  "bath-brush": 25,
  "puppy-intro": 15,
  "nail-clipping": 12,
  "home-grooming": 45,
  "teeth-cleaning": 30,
};
export const getServiceBasePrice = (serviceid: string) => SERVICE_BASE_PRICE[serviceid] ?? 0;

/**
 * The revenue figure to use for a booking: the actual price the groomer
 * recorded if there is one, otherwise an estimate (base service price ×
 * number of dogs). Also reports whether the figure is a real recorded
 * amount or just an estimate, so reporting UI can label it honestly.
 */
export const getBookingRevenue = (apt: Appointment): { amount: number; isActual: boolean } => {
  // Round to the nearest penny so summing many decimal prices (JS floating point,
  // e.g. 0.1 + 0.2 = 0.30000000000000004) never leaks into revenue totals.
  if (apt.actual_price !== null && apt.actual_price !== undefined) {
    return { amount: Math.round(apt.actual_price * 100) / 100, isActual: true };
  }
  // A missed appointment (no-show) auto-completes like any other, but nothing was
  // actually charged — don't let it inflate revenue reports with the estimate.
  // If a no-show fee was charged, entering an actual_price above still takes precedence.
  if (apt.missed) {
    return { amount: 0, isActual: true };
  }
  return { amount: getServiceBasePrice(apt.serviceid) * (apt.number_of_dogs || 1), isActual: false };
};

// "09:00:00" -> "9:00 am", "14:30" -> "2:30 pm"
const formatClockTime = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  if (Number.isNaN(h)) return time;
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m || 0).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
};

// Built by hand so it always reads "Monday, 11 January 2027" whatever the browser's date style.
const formatLongDate = (date: string) => {
  const d = new Date(`${String(date).slice(0, 10)}T00:00:00`);
  return `${d.toLocaleDateString("en-GB", { weekday: "long" })}, ${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "long" })} ${d.getFullYear()}`;
};

export const buildConfirmationMessage = (appointment: Appointment) => {
  const confirmedDate = appointment.confirmed_date || appointment.date;
  const when = confirmedDate ? formatLongDate(confirmedDate) : "a date to be confirmed";
  const time = appointment.confirmed_time ? formatClockTime(appointment.confirmed_time) : "a time to be confirmed";
  const location = LOCATIONS.find((loc) => loc.id === appointment.locationid);
  const place = location?.confirmationPlace || `at our ${getLocationName(appointment.locationid)}`;
  return [
    `Thank you for booking ${appointment.dogname} in for a pamper with Rachel on ${when} at ${time}.`,
    `Your appointment is with Maisey Days Dog Grooming, ${place}.`,
    `Please reply YES to confirm your booking. If you need to cancel or reschedule, please give us at least 48 hours’ notice where possible. As we’re self-employed groomers, this really helps us manage our appointments and offer the slot to another customer. Thanks so much for understanding!`,
    `If you have any questions, message Rachel on 07368 465966. We look forward to seeing you both!`,
  ].join("\n\n");
};

export const buildCancellationMessage = (appointment: Appointment) => {
  const bookedDate = appointment.confirmed_date || appointment.date;
  const when = bookedDate ? ` on ${formatLongDate(bookedDate)}${appointment.confirmed_time ? ` at ${formatClockTime(appointment.confirmed_time)}` : ""}` : "";
  return [
    `We are sorry that your ${getServiceName(appointment.serviceid)} appointment for ${appointment.dogname}${when} has been cancelled at Maisey Days.`,
    `If you would like to rebook please contact Maisey Days on 07368 465966, or you can rebook online.`,
    `If you have paid a deposit, refunds usually reach your account within 5 - 10 working days.`,
    `We hope to see you again in the near future.`,
    `Best wishes,\nRachel at Maisey Days Dog Grooming.`,
  ].join("\n\n");
};

export const buildRebookNudgeMessage = (appointment: Appointment) => {
  return `Hi ${appointment.ownername}, it's been a little while since ${appointment.dogname}'s last groom with us at Maisey Days Dog Grooming! Would you like to book their next appointment? 🐾`;
};

export const sendCustomerCancellationSms = async (appointment: Appointment) => {
  if (!appointment.phone) {
    throw new Error("Customer phone number is missing.");
  }
  const message = buildCancellationMessage(appointment);
  const result = await invokeEdgeFunction("send-customer-confirmation-sms", {
    to: appointment.phone,
    message,
    bookingId: appointment.id,
  });
  if (!Boolean((result as any)?.success ?? false)) {
    const providerError = (result as any)?.error || "SMS provider rejected the message.";
    throw new Error(`SMS failed: ${providerError}`);
  }
  await logBookingNote("message_sent", appointment, { channel: "sms", kind: "cancellation", message });
  return true;
};

export const sendCustomerConfirmationSms = async (appointment: Appointment) => {
  if (!appointment.phone) {
    throw new Error("Customer phone number is missing.");
  }

  const message = buildConfirmationMessage(appointment);

  const result = await invokeEdgeFunction("send-customer-confirmation-sms", {
    to: appointment.phone,
    message,
    bookingId: appointment.id,
  });
  const smsSuccess = Boolean((result as any)?.success ?? false);
  if (!smsSuccess) {
    const providerError = (result as any)?.error || "SMS provider rejected the message.";
    throw new Error(`SMS failed: ${providerError}`);
  }
  await logBookingNote("message_sent", appointment, { channel: "sms", kind: "confirmation", message });

  return true;
};

export type ConfirmChannel = "sms" | "whatsapp" | "email" | "none";

/** Free: emails the confirmation (same wording as WhatsApp/SMS) from the business address. */
export const sendCustomerConfirmationEmail = async (appointment: Appointment) => {
  if (!appointment.email) {
    throw new Error("Customer email address is missing.");
  }
  const message = buildConfirmationMessage(appointment);
  await sendCustomEmail(
    appointment.email,
    appointment.ownername,
    `Booking confirmed: ${appointment.dogname}`,
    `Hi ${getFirstName(appointment.ownername)},\n\n${message}\n\nWarm regards,\nRachel\nMaisey Days Dog Grooming 🐾`,
    EMAIL_CUSTOMER_REPLY_TO,
  );
  await logBookingNote("message_sent", appointment, { channel: "email", kind: "confirmation", message });
};

export const confirmAppointmentBooking = async (
  appointment: Appointment,
  confirmation: {
    confirmedDate: string;
    confirmedTime: string;
    confirmedDurationMinutes: number;
  },
  channel: ConfirmChannel = "sms",
) => {
  if (!appointment.id) {
    throw new Error("Booking ID is required to confirm.");
  }

  // Safety check: If already confirmed with SMS sent, don't send again
  if (appointment.is_confirmed && appointment.confirmation_sent_at) {
    console.warn(`Booking ${appointment.id} already confirmed. Skipping duplicate SMS.`);
    // Still update the booking details but skip SMS
    await updateAppointment(appointment.id, {
      status: "confirmed",
      booking_status: "confirmed",
      is_confirmed: true,
      confirmed_date: confirmation.confirmedDate,
      confirmed_time: confirmation.confirmedTime,
      confirmed_duration_minutes: confirmation.confirmedDurationMinutes,
    });
    return;
  }

  const nowIso = new Date().toISOString();
  const smsPayload: Appointment = {
    ...appointment,
    confirmed_date: confirmation.confirmedDate,
    confirmed_time: confirmation.confirmedTime,
    confirmed_duration_minutes: confirmation.confirmedDurationMinutes,
  };

  // WhatsApp messages are opened/sent by the admin in the browser, so only SMS goes via Vonage
  if (channel === "sms") {
    const smsSent = await sendCustomerConfirmationSms(smsPayload);
    if (!smsSent) {
      throw new Error("SMS confirmation failed to send.");
    }
  } else if (channel === "email") {
    await sendCustomerConfirmationEmail(smsPayload);
  }
  // SMS is recorded by sendCustomerConfirmationSms itself.
  if (channel === "whatsapp") {
    await logBookingNote("message_sent", smsPayload, { channel, kind: "confirmation", message: buildConfirmationMessage(smsPayload) });
  }

  await updateAppointment(appointment.id, {
    status: "confirmed",
    booking_status: "confirmed",
    is_confirmed: true,
    confirmed_date: confirmation.confirmedDate,
    confirmed_time: confirmation.confirmedTime,
    confirmed_duration_minutes: confirmation.confirmedDurationMinutes,
    confirmed_at: nowIso,
    ...(channel !== "none" ? { confirmation_sent_at: nowIso } : {}),
  });
};

export const getAvailabilityOverrides = async (): Promise<AvailabilitySlot[]> => {
  try {
    const { data, error } = await supabase.from("availability_overrides").select("*");
    if (error) throw error;
    return data || [];
  } catch (err) {
    return [];
  }
};

export const toggleSlotAvailability = async (locationId: string, date: string, time: string, isAvailable: boolean) => {
  await supabase.from("availability_overrides").delete().match({ locationId, date, time });
  await supabase.from("availability_overrides").insert([{ locationId, date, time, isAvailable }]);
};

export const getWeeklyTemplate = async (): Promise<WeeklyTemplate> => {
  try {
    const { data, error } = await supabase.from("weekly_templates").select("*");
    if (error) throw error;
    const result: WeeklyTemplate = {};
    data?.forEach((row) => {
      result[row.locationId] = row.template_data;
    });
    if (Object.keys(result).length === 0) {
      LOCATIONS.forEach((loc) => {
        result[loc.id] = {};
        for (let i = 0; i < 7; i++) result[loc.id][i] = [...STANDARD_HOURS];
      });
    }
    return result;
  } catch (err) {
    const fallback: WeeklyTemplate = {};
    LOCATIONS.forEach((loc) => {
      fallback[loc.id] = {};
      for (let i = 0; i < 7; i++) fallback[loc.id][i] = [...STANDARD_HOURS];
    });
    return fallback;
  }
};

export const saveWeeklyTemplate = async (template: WeeklyTemplate) => {
  for (const locationId in template) {
    await supabase.from("weekly_templates").upsert({ locationId, template_data: template[locationId] }, { onConflict: "locationId" });
  }
};

export const isSlotAvailable = async (locationId: string, date: string, time: string): Promise<boolean> => {
  try {
    const [year, month, day] = date.split("-").map(Number);
    const dateObj = new Date(year, month - 1, day);
    const dayOfWeek = dateObj.getDay();

    const allTemplates = await getWeeklyTemplate();
    const locationTemplate = allTemplates[locationId];
    if (locationTemplate?.[dayOfWeek] && !locationTemplate[dayOfWeek].includes(time)) return false;

    const overrides = await getAvailabilityOverrides();
    const override = overrides.find((o) => o.locationId === locationId && o.date === date && o.time === time);
    if (override && !override.isAvailable) return false;

    const appointments = await getAppointments();
    const isBooked = appointments.some((a) => a.locationid === locationId && a.date === date && a.time === time);
    return !isBooked;
  } catch (err) {
    return true;
  }
};

/** Uploads the optional dog photo up front, so it survives the redirect to Stripe. */
export const prepareBookingPhoto = async (appointment: Appointment, photo: File): Promise<string | null> => {
  try {
    return await uploadBookingPhoto(appointment, photo);
  } catch (err) {
    console.error("Photo upload failed:", err);
    return null;
  }
};

export const sendBookingEmail = async (appointment: Appointment, photo?: File | null, options?: { photoLink?: string | null; depositPaid?: number }) => {
  try {
    const locationName = LOCATIONS.find((l) => l.id === appointment.locationid)?.name || appointment.locationid;
    const serviceName = getServiceNameSync(appointment.serviceid);
    let photoLink: string | null = options?.photoLink ?? null;
    if (photo) {
      try {
        console.log("Attempting to upload photo...");
        photoLink = await uploadBookingPhoto(appointment, photo);
        console.log("Photo uploaded successfully:", photoLink);
      } catch (uploadErr) {
        console.error("Photo upload failed:", uploadErr);
        // Continue with email even if photo fails
        photoLink = null;
      }
    }
    // Format date to DD/MM/YYYY
    const formatDate = (dateStr: string) => {
      const [year, month, day] = dateStr.split("-");
      return `${day}/${month}/${year}`;
    };
    // Format time to use 'in the'
    const formatTime = (time: string) => {
      return `in the ${time}`;
    };
    const summaryMessage = `
NEW BOOKING REQUEST

Dog: ${appointment.dogname} (${appointment.dogbreed})
Date of Requested Appointment: ${formatDate(appointment.date)} ${formatTime(appointment.time)}
Location: ${locationName}
Service: ${serviceName}
Deposit: ${options?.depositPaid ? `£${options.depositPaid} paid` : "Not taken"}
Owner: ${appointment.ownername}
Email: ${appointment.email}
Phone: ${appointment.phone || "Not provided"}
Notes: ${appointment.notes || "None"}
Contact Share Consent: ${appointment.marketingConsent ? (appointment.marketingConsent === "yes" ? "YES - May share contact details with Maisey Days Dog Grooming for alternative booking" : "NO - Do not share contact details") : "Not specified"}
${photoLink ? `\nPhoto for ${appointment.dogname} (Owner: ${appointment.ownername}, ${appointment.email}):\n${photoLink}` : "\nNo photo provided"}
    `;
    let response: Response;
    console.log("Sending email with payload:", {
      _subject: `New Booking: ${appointment.dogname}`,
      hasPhoto: !!photoLink,
    });
    response = await fetch(EMAIL_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        _subject: `New Booking: ${appointment.dogname}`,
        message: summaryMessage,
        email: appointment.email,
        _replyto: appointment.email,
        name: appointment.ownername,
      }),
    });
    console.log("Email response:", response.status, response.ok);
    return response.ok;
  } catch (e) {
    return false;
  }
};

export const sendConfirmationEmail = async (appointment: Appointment, depositPaid?: number) => {
  try {
    const result = await invokeEdgeFunction("send-customer-email", {
      to: appointment.email,
      name: appointment.ownername,
      template: "booking-received",
      dogName: appointment.dogname,
      date: appointment.date,
      serviceName: getServiceNameSync(appointment.serviceid),
      locationName: LOCATIONS.find((l) => l.id === appointment.locationid)?.name || appointment.locationid,
      depositPaid: depositPaid || 0,
    });
    return Boolean((result as any)?.success);
  } catch (e) {
    console.error("Error sending confirmation email:", e);
    return false;
  }
};

export const sendHolidayEnquiryConfirmation = async (name: string, email: string): Promise<boolean> => {
  try {
    const result = await invokeEdgeFunction("send-customer-email", {
      to: email,
      name,
      template: "holiday-enquiry",
    });
    return Boolean((result as any)?.success);
  } catch (e) {
    console.error("Error sending holiday enquiry confirmation:", e);
    return false;
  }
};

/**
 * Sends a free-form email typed by the admin, through the authenticated
 * dirtydawggrooming.co.uk domain rather than a personal inbox (replying from
 * a personal inbox is what was landing customers' replies in spam).
 */
export const sendCustomEmail = async (to: string, name: string, subject: string, message: string, replyTo?: string) => {
  const result = await invokeEdgeFunction("send-customer-email", {
    to,
    name,
    template: "custom",
    subject,
    message,
    replyTo: replyTo || "",
  });
  if (!(result as any)?.success) {
    throw new Error((result as any)?.error || "Email failed to send.");
  }
};

// A row's locationid of null means "both locations". Matching rules:
//  - locationId === ALL_LOCATIONS: every row counts, regardless of location (admin viewing "All Locations"),
//    except rows for a salon that has closed (Caister), which no longer block anything
//  - locationId is a specific id: rows for that location, plus "both locations" rows
//  - locationId is falsy (not passed): only "both locations" rows — a conservative default for
//    general/site-wide use (e.g. the footer's open-days text) that isn't tied to one booking's location
const matchesLocationScope = (rowLocationId: string | null, locationId?: string) => {
  if (locationId === ALL_LOCATIONS) return !rowLocationId || !LOCATIONS.some((l) => l.id === rowLocationId && isLocationClosed(l));
  if (!locationId) return rowLocationId === null;
  return rowLocationId === null || rowLocationId === locationId;
};

export const getUnavailableDays = async (locationId?: string): Promise<string[]> => {
  try {
    const { data, error } = await supabase.from("availabilities").select("date, day_of_week, locationid, start_time").eq("isAvailable", false);

    if (error) {
      console.error("Error fetching unavailable dates:", error);
      return [];
    }

    // start_time !== null means the closure only covers part of the day, so the
    // date itself stays bookable — getAvailableSlotTimes blocks just those hours.
    const dates = (data || []).filter((d) => d.date !== null && d.day_of_week === null && d.start_time === null && matchesLocationScope(d.locationid, locationId)).map((d) => d.date);
    return dates;
  } catch (err) {
    console.error("Error in getUnavailableDays:", err);
    return [];
  }
};

export const getUnavailableWeekdays = async (locationId?: string): Promise<number[]> => {
  try {
    const { data, error } = await supabase.from("availabilities").select("day_of_week, date, locationid, start_time").eq("isAvailable", false);

    if (error) {
      console.error("Error fetching unavailable weekdays:", error);
      return [];
    }

    // start_time !== null means the closure only covers part of the day, so the
    // weekday itself stays bookable — getAvailableSlotTimes blocks just those hours.
    const weekdays = (data || []).filter((d) => d.day_of_week !== null && d.date === null && d.start_time === null && matchesLocationScope(d.locationid, locationId)).map((d) => d.day_of_week);
    return weekdays;
  } catch (err) {
    console.error("Error in getUnavailableWeekdays:", err);
    return [];
  }
};

export interface UnavailabilityEntry {
  id: string;
  date: string | null;
  day_of_week: number | null;
  locationid: string | null;
  reason: string;
  start_time: string | null;
  end_time: string | null;
}

/** Every individual closed date, unfiltered — for the admin Closed Dates management list. */
export const getUnavailableDayEntries = async (): Promise<UnavailabilityEntry[]> => {
  const { data, error } = await supabase.from("availabilities").select("id, date, day_of_week, locationid, reason, start_time, end_time").eq("isAvailable", false).not("date", "is", null);
  if (error) {
    console.error("Error fetching unavailable day entries:", error);
    return [];
  }
  return data || [];
};

/** Every recurring weekday closure, unfiltered — for the admin Closed Dates management list. */
export const getUnavailableWeekdayEntries = async (): Promise<UnavailabilityEntry[]> => {
  const { data, error } = await supabase.from("availabilities").select("id, date, day_of_week, locationid, reason, start_time, end_time").eq("isAvailable", false).not("day_of_week", "is", null);
  if (error) {
    console.error("Error fetching unavailable weekday entries:", error);
    return [];
  }
  return data || [];
};

/** locationId null/omitted = closes it for both locations. startTime/endTime omitted = closed all day. */
export const saveUnavailableDay = async (date: string, reason: string, locationId?: string | null, startTime?: string | null, endTime?: string | null) => {
  try {
    const { error } = await supabase.from("availabilities").insert([{ date, isAvailable: false, reason, locationid: locationId || null, start_time: startTime || null, end_time: endTime || null }]);
    if (error) {
      console.error("Error saving unavailable day:", error);
      throw error;
    }
  } catch (err) {
    console.error("Catch error in saveUnavailableDay:", err);
    throw err;
  }
};

/** Removes a single closed-date or recurring-weekday row by its own id (shared table, so one remove works for both). */
export const removeUnavailableEntry = async (id: string) => {
  try {
    const { error } = await supabase.from("availabilities").delete().eq("id", id);
    if (error) {
      console.error("Error removing unavailability entry:", error);
      throw error;
    }
  } catch (err) {
    console.error("Catch error in removeUnavailableEntry:", err);
    throw err;
  }
};

/** Closes every date from startDate to endDate (inclusive) — e.g. booking off a holiday in one go. locationId null/omitted = closes it for both locations. */
export const saveUnavailableDateRange = async (startDate: string, endDate: string, reason: string, locationId?: string | null) => {
  try {
    const start = new Date(`${startDate}T00:00:00`);
    const end = new Date(`${endDate}T00:00:00`);
    const datesInRange: string[] = [];

    // Generate all dates between start and end (inclusive)
    for (let date = new Date(start); date <= end; date.setDate(date.getDate() + 1)) {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      datesInRange.push(`${year}-${month}-${day}`);
    }

    for (const dateStr of datesInRange) {
      await saveUnavailableDay(dateStr, reason, locationId);
    }

    return datesInRange.length;
  } catch (err) {
    console.error("Catch error in saveUnavailableDateRange:", err);
    throw err;
  }
};

/**
 * locationId null/omitted = closes it for both locations. startTime/endTime
 * omitted = closed all day; otherwise only that window is blocked, so the rest
 * of the day stays bookable. Only replaces an existing entry for the same day +
 * same location scope, leaving other locations' closures for that weekday untouched.
 */
export const saveUnavailableWeekday = async (dayOfWeek: number, reason: string, locationId?: string | null, startTime?: string | null, endTime?: string | null) => {
  try {
    let deleteQuery = supabase.from("availabilities").delete().eq("day_of_week", dayOfWeek);
    deleteQuery = locationId ? deleteQuery.eq("locationid", locationId) : deleteQuery.is("locationid", null);
    await deleteQuery;

    // Omit date field entirely so it stays null
    const { error } = await supabase.from("availabilities").insert([{ day_of_week: dayOfWeek, isAvailable: false, reason, locationid: locationId || null, start_time: startTime || null, end_time: endTime || null }]);

    if (error) {
      console.error("Error saving unavailable weekday:", error);
      throw error;
    }
  } catch (err) {
    console.error("Catch error in saveUnavailableWeekday:", err);
    throw err;
  }
};

const timeToMinutes = (time: string) => {
  const [hours, minutes] = time.split(":").map(Number);
  return (hours || 0) * 60 + (minutes || 0);
};

// Older pending bookings requested a rough preference instead of an exact slot
const LEGACY_PREFERENCE_SLOTS: Record<string, string[]> = {
  morning: ["08:00", "10:00"],
  afternoon: ["12:00", "14:00"],
  evening: ["16:00", "18:00"],
};

const blockOverlappingSlots = (blocked: Set<string>, slotTimes: string[], startMinutes: number, durationMinutes: number) => {
  const endMinutes = startMinutes + durationMinutes;
  slotTimes.forEach((slot) => {
    const slotStart = timeToMinutes(slot);
    if (startMinutes < slotStart + SLOT_DURATION_MINUTES && endMinutes > slotStart) {
      blocked.add(slot);
    }
  });
};

const toLocalDateString = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * Minimum-notice rule for web bookings: today is never bookable, and tomorrow
 * only opens up from midday onwards (the 08:00/10:00 slots are blocked).
 * Admin bookings bypass this via enforceLeadTime: false.
 */
const MIDDAY_MINUTES = 12 * 60;
const applyLeadTimeRule = (blocked: Set<string>, slotTimes: string[], date: string) => {
  const now = new Date();
  const todayStr = toLocalDateString(now);
  if (date === todayStr) {
    slotTimes.forEach((slot) => blocked.add(slot));
    return;
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (date === toLocalDateString(tomorrow)) {
    slotTimes.forEach((slot) => {
      if (timeToMinutes(slot) < MIDDAY_MINUTES) blocked.add(slot);
    });
  }
};

/** Partial-day closures (start_time set) covering this date, either a one-off for this exact date or a recurring weekday. Full-day closures are handled separately by isDateAvailable, since they block the whole date rather than specific slots. */
const getUnavailabilityTimeBlocks = async (locationId: string, date: string): Promise<{ startMinutes: number; endMinutes: number }[]> => {
  try {
    const dayOfWeek = new Date(`${date}T00:00:00`).getDay();
    const { data, error } = await supabase.from("availabilities").select("date, day_of_week, locationid, start_time, end_time").eq("isAvailable", false).not("start_time", "is", null);
    if (error) {
      console.error("Error fetching unavailability time blocks:", error);
      return [];
    }
    return (data || [])
      .filter((d) => matchesLocationScope(d.locationid, locationId) && (d.date === date || (d.date === null && d.day_of_week === dayOfWeek)))
      .map((d) => ({ startMinutes: timeToMinutes(d.start_time as string), endMinutes: timeToMinutes((d.end_time as string) || (d.start_time as string)) }));
  } catch (err) {
    console.error("Error in getUnavailabilityTimeBlocks:", err);
    return [];
  }
};

/**
 * Returns the free 2-hour slot start times for a location on a date.
 * Both pending requests and confirmed bookings block their slot.
 * enforceLeadTime (default true) stops customers booking today or before
 * tomorrow midday; pass false for admin-created bookings.
 */
export const getAvailableSlotTimes = async (locationId: string, date: string, options?: { enforceLeadTime?: boolean }): Promise<string[]> => {
  const enforceLeadTime = options?.enforceLeadTime ?? true;
  if (enforceLeadTime && (isBeforeBookableFrom(locationId, date) || isAfterBookableUntil(locationId, date))) return [];
  const slotTimes = getLocationSlotTimes(locationId);
  const dayOfWeek = new Date(`${date}T00:00:00`).getDay();
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  if (!BOOKABLE_WEEKDAYS.includes(dayOfWeek) && !isWeekend) return [];
  if (isWeekend) {
    const weekendsEnabled = await getHolidaySettings()
      .then((s) => s.weekends_enabled)
      .catch(() => true);
    if (!weekendsEnabled) return [];
  }

  const dateOpen = await isDateAvailable(locationId, date);
  if (!dateOpen) return [];

  try {
    const { data, error } = await supabase
      .from("appointments")
      .select("date, time, requested_time_preference, status, booking_status, created_at, confirmed_date, confirmed_time, confirmed_duration_minutes, locationid")
      .or(`date.eq.${date},confirmed_date.eq.${date}`);
    if (error) throw error;

    const blocked = new Set<string>();
    for (const row of data || []) {
      if (normalizeLocationId(row.locationid) !== locationId) continue;
      const schedule = getEffectiveSchedule(row as Appointment);
      if (!schedule || schedule.date !== date) continue;
      blockOverlappingSlots(blocked, slotTimes, schedule.startMinutes, schedule.durationMinutes);
    }

    const timeBlocks = await getUnavailabilityTimeBlocks(locationId, date);
    for (const block of timeBlocks) {
      blockOverlappingSlots(blocked, slotTimes, block.startMinutes, block.endMinutes - block.startMinutes);
    }

    if (enforceLeadTime) applyLeadTimeRule(blocked, slotTimes, date);

    return slotTimes.filter((slot) => !blocked.has(slot));
  } catch (err) {
    console.error("Slot availability check failed:", err);
    // Fail open (matching existing availability behaviour) rather than blocking all bookings
    return [...slotTimes];
  }
};

/** Returns the effective diary slot for a booking: confirmed time wins, else the requested slot. */
export const getEffectiveSchedule = (apt: Appointment): { date: string; startMinutes: number; durationMinutes: number; timeLabel: string } | null => {
  if (apt.status === "cancelled" || apt.booking_status === "cancelled") return null;
  // A slot is held while the customer pays; if they walk away, it's released.
  if (apt.booking_status === "awaiting_payment" && (!apt.created_at || Date.now() - new Date(apt.created_at).getTime() > PAYMENT_HOLD_MINUTES * 60 * 1000)) return null;

  if (apt.confirmed_date && apt.confirmed_time) {
    const timeLabel = String(apt.confirmed_time).slice(0, 5);
    return {
      date: apt.confirmed_date,
      startMinutes: timeToMinutes(timeLabel),
      durationMinutes: Number(apt.confirmed_duration_minutes) || SLOT_DURATION_MINUTES,
      timeLabel,
    };
  }

  if (!apt.date) return null;
  const requested = String(apt.time || apt.requested_time_preference || "").trim();
  if (/^\d{1,2}:\d{2}$/.test(requested)) {
    return { date: apt.date, startMinutes: timeToMinutes(requested), durationMinutes: SLOT_DURATION_MINUTES, timeLabel: requested };
  }
  const legacySlots = LEGACY_PREFERENCE_SLOTS[requested.toLowerCase()];
  if (legacySlots?.length) {
    return { date: apt.date, startMinutes: timeToMinutes(legacySlots[0]), durationMinutes: legacySlots.length * SLOT_DURATION_MINUTES, timeLabel: `${requested} (TBC)` };
  }
  // No usable time at all — place at the first slot, flagged as TBC
  return { date: apt.date, startMinutes: timeToMinutes(SLOT_TIMES[0]), durationMinutes: SLOT_DURATION_MINUTES, timeLabel: "time TBC" };
};

/**
 * Finds an existing booking that overlaps the given date/time/duration at a location.
 * Used to warn the admin before creating a double booking. Returns null when clear.
 */
export const findBookingClash = async (locationId: string, date: string, time: string, durationMinutes: number, excludeAppointmentId?: string): Promise<Appointment | null> => {
  try {
    const { data, error } = await supabase
      .from("appointments")
      .select("*")
      .or(`date.eq.${date},confirmed_date.eq.${date}`);
    if (error) throw error;

    const start = timeToMinutes(time);
    const end = start + durationMinutes;

    for (const row of data || []) {
      if (excludeAppointmentId && row.id === excludeAppointmentId) continue;
      if (normalizeLocationId(row.locationid) !== locationId) continue;
      const schedule = getEffectiveSchedule(row as Appointment);
      if (!schedule || schedule.date !== date) continue;
      if (start < schedule.startMinutes + schedule.durationMinutes && end > schedule.startMinutes) {
        return row as Appointment;
      }
    }
    return null;
  } catch (err) {
    console.error("Clash check failed:", err);
    return null;
  }
};

/** Live bookings at a location on a date, earliest first. Used to show the admin which times are taken. */
export const getDayBookings = async (locationId: string, date: string): Promise<{ apt: Appointment; startMinutes: number; durationMinutes: number }[]> => {
  try {
    const { data, error } = await supabase
      .from("appointments")
      .select("*")
      .or(`date.eq.${date},confirmed_date.eq.${date}`);
    if (error) throw error;

    const bookings: { apt: Appointment; startMinutes: number; durationMinutes: number }[] = [];
    for (const row of data || []) {
      if (normalizeLocationId(row.locationid) !== locationId) continue;
      const schedule = getEffectiveSchedule(row as Appointment);
      if (!schedule || schedule.date !== date) continue;
      bookings.push({ apt: row as Appointment, startMinutes: schedule.startMinutes, durationMinutes: schedule.durationMinutes });
    }
    return bookings.sort((a, b) => a.startMinutes - b.startMinutes);
  } catch (err) {
    console.error("Day bookings lookup failed:", err);
    return [];
  }
};

/** True when the location isn't taking online bookings yet for this date (e.g. a new salon that hasn't opened). */
export const isBeforeBookableFrom = (locationId: string, date: string) => {
  const bookableFrom = LOCATIONS.find((l) => l.id === locationId)?.bookableFrom;
  return !!bookableFrom && date < bookableFrom;
};

/** True when the location has stopped taking online bookings for this date (after its last bookable day). */
export const isAfterBookableUntil = (locationId: string, date: string) => {
  const bookableUntil = LOCATIONS.find((l) => l.id === locationId)?.bookableUntil;
  return !!bookableUntil && date > bookableUntil;
};

export const isDateAvailable = async (locationId: string, date: string): Promise<boolean> => {
  try {
    if (isBeforeBookableFrom(locationId, date)) return false;
    // Check if specific date is unavailable
    const unavailableDates = await getUnavailableDays(locationId);
    if (unavailableDates.includes(date)) return false;

    // Check if day of week is unavailable
    const [year, month, day] = date.split("-").map(Number);
    const dateObj = new Date(year, month - 1, day);
    const dayOfWeek = dateObj.getDay();

    const unavailableWeekdays = await getUnavailableWeekdays(locationId);
    if (unavailableWeekdays.includes(dayOfWeek)) return false;

    return true;
  } catch (err) {
    return true;
  }
};

export const saveUnavailableDays = async (locationId: string, days: number[]) => {
  // This function is no longer used
  return;
};

export const exportAppointmentsToExcel = (appointments: Appointment[]) => {
  const headers = ["Dog Name", "Breed", "Owner", "Email", "Service", "Location", "Date", "Time", "Notes", "Status"];
  const rows = appointments.map((a) => [a.dogname, a.dogbreed, a.ownername, a.email, a.serviceid, a.locationid, a.date, a.time, a.notes || "", a.status]);

  let csv = headers.join(",") + "\n";
  rows.forEach((row) => {
    csv += row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",") + "\n";
  });

  const blob = new Blob([csv], { type: "text/csv" });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `bookings-${new Date().toISOString().split("T")[0]}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.URL.revokeObjectURL(url);
};

export const getReminderSettings = async () => {
  const { data, error } = await supabase.from("reminder_settings").select("*").eq("id", 1).single();
  if (error) throw new Error(error.message);
  return data;
};

export const updateReminderSettings = async (settings: any) => {
  const { error } = await supabase
    .from("reminder_settings")
    .update({
      ...settings,
      updated_at: new Date().toISOString(),
    })
    .eq("id", 1);
  if (error) throw new Error(error.message);
};

export const getHolidaySettings = async (): Promise<{
  holiday_start: string | null;
  holiday_end: string | null;
  advert_start: string | null;
  advert_end: string | null;
  advert_text: string | null;
  advert_color: string | null;
  weekends_enabled: boolean;
  google_review_link: string | null;
}> => {
  const { data, error } = await supabase
    .from("holiday_settings")
    .select("holiday_start, holiday_end, advert_start, advert_end, advert_text, advert_color, weekends_enabled, google_review_link")
    .eq("id", 1)
    .single();
  if (error) throw new Error(error.message);
  return { ...data, weekends_enabled: data.weekends_enabled ?? true };
};

export const updateGoogleReviewLink = async (link: string | null) => {
  const { error } = await supabase
    .from("holiday_settings")
    .update({ google_review_link: link || null, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw new Error(error.message);
};

export const updateHolidaySettings = async (holidayStart: string | null, holidayEnd: string | null) => {
  const { error } = await supabase
    .from("holiday_settings")
    .update({ holiday_start: holidayStart || null, holiday_end: holidayEnd || null, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw new Error(error.message);
};

export const updateWeekendBookingsEnabled = async (enabled: boolean) => {
  const { error } = await supabase
    .from("holiday_settings")
    .update({ weekends_enabled: enabled, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw new Error(error.message);
};

export const updateAdvertSettings = async (advertStart: string | null, advertEnd: string | null, advertText: string | null, advertColor: string | null) => {
  const { error } = await supabase
    .from("holiday_settings")
    .update({ advert_start: advertStart || null, advert_end: advertEnd || null, advert_text: advertText || null, advert_color: advertColor || null, updated_at: new Date().toISOString() })
    .eq("id", 1);
  if (error) throw new Error(error.message);
};

export const getAllDogNotes = async (): Promise<Record<string, Record<string, string>>> => {
  const { data, error } = await supabase
    .from("dog_notes")
    .select("owner_email, dog_name, notes")
    .neq("notes", "");
  if (error) throw new Error(error.message);
  const result: Record<string, Record<string, string>> = {};
  for (const row of data ?? []) {
    if (!result[row.owner_email]) result[row.owner_email] = {};
    result[row.owner_email][row.dog_name] = row.notes;
  }
  return result;
};

export const getDogNotes = async (ownerEmail: string): Promise<Record<string, string>> => {
  const { data, error } = await supabase
    .from("dog_notes")
    .select("dog_name, notes")
    .eq("owner_email", ownerEmail);
  if (error) throw new Error(error.message);
  return Object.fromEntries((data ?? []).map((row) => [row.dog_name, row.notes]));
};

export const upsertDogNote = async (ownerEmail: string, dogName: string, notes: string) => {
  const { error } = await supabase.from("dog_notes").upsert(
    { owner_email: ownerEmail, dog_name: dogName, notes, updated_at: new Date().toISOString() },
    { onConflict: "owner_email,dog_name" }
  );
  if (error) throw new Error(error.message);
};

// ============================================================
// DOG NOTES (dated entries) AND ORAL CARE CHART
// Both follow the dog (owner email + dog name), not a single booking.
// ============================================================

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

// Finds the dog's notes row whatever the capitalisation of the email or name.
const findDogNoteRow = async (ownerEmail: string, dogName: string) => {
  const { data, error } = await supabase.from("dog_notes").select("id, owner_email, dog_name, notes").ilike("owner_email", ownerEmail.trim());
  if (error) throw new Error(error.message);
  return (data ?? []).find((row) => sameText(row.dog_name, dogName)) ?? null;
};

export const getDogNoteText = async (ownerEmail: string, dogName: string): Promise<string> => {
  const row = await findDogNoteRow(ownerEmail, dogName);
  return row?.notes ?? "";
};

const writeDogNoteText = async (row: { id: number } | null, ownerEmail: string, dogName: string, notes: string) => {
  const result = row
    ? await supabase.from("dog_notes").update({ notes, updated_at: new Date().toISOString() }).eq("id", row.id)
    : await supabase.from("dog_notes").insert({ owner_email: ownerEmail.trim().toLowerCase(), dog_name: dogName.trim(), notes, updated_at: new Date().toISOString() });
  if (result.error) throw new Error(result.error.message);
};

/** Adds a new entry at the top of the dog's notes, stamped with today's date. Returns the full notes text. */
export const addDatedDogNote = async (ownerEmail: string, dogName: string, text: string): Promise<string> => {
  const row = await findDogNoteRow(ownerEmail, dogName);
  const stamp = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const entry = `${stamp}: ${text.trim()}`;
  const notes = row?.notes ? `${entry}\n\n${row.notes}` : entry;
  await writeDogNoteText(row, ownerEmail, dogName, notes);
  return notes;
};

/** Replaces the whole notes text, for correcting mistakes. */
export const replaceDogNoteText = async (ownerEmail: string, dogName: string, notes: string) => {
  const row = await findDogNoteRow(ownerEmail, dogName);
  await writeDogNoteText(row, ownerEmail, dogName, notes);
};

export const getOralCareEntries = async (ownerEmail: string, dogName: string): Promise<OralCareEntry[]> => {
  const { data, error } = await supabase.from("md_dog_oral_care").select("*").ilike("owner_email", ownerEmail.trim()).order("recorded_on", { ascending: false }).order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  return ((data ?? []) as OralCareEntry[]).filter((row) => sameText(row.dog_name, dogName));
};

export const addOralCareEntry = async (entry: { ownerEmail: string; dogName: string; tooth: string; condition: string; note?: string; recordedOn: string }) => {
  const { error } = await supabase.from("md_dog_oral_care").insert({
    owner_email: entry.ownerEmail.trim().toLowerCase(),
    dog_name: entry.dogName.trim(),
    tooth: entry.tooth,
    condition: entry.condition,
    note: entry.note?.trim() || null,
    recorded_on: entry.recordedOn,
  });
  if (error) throw new Error(error.message);
};

export const deleteOralCareEntry = async (id: string) => {
  const { error } = await supabase.from("md_dog_oral_care").delete().eq("id", id);
  if (error) throw new Error(error.message);
};

// ============================================================
// STRIPE DEPOSITS
// ============================================================

/** Saves a web request in the "awaiting_payment" state; it only becomes a pending booking once the deposit is paid. */
export const saveAppointmentAwaitingPayment = async (app: Appointment): Promise<string> => {
  const rows = await saveAppointment({
    ...app,
    status: "pending",
    booking_status: "awaiting_payment",
    deposit_paid: false,
    deposit_amount: DEPOSIT_PER_DOG * (app.number_of_dogs || 1),
  });
  const id = rows?.[0]?.id;
  if (!id) throw new Error("Could not save your booking. Please try again.");
  return id;
};

/** Returns a Stripe Checkout URL, or { paid: true } when carried-over credit covers the whole deposit. */
export const startDepositCheckout = async (appointmentId: string): Promise<{ url?: string; paid?: boolean }> => {
  return invokeEdgeFunction("md-deposit-checkout", { action: "create", appointmentId, origin: window.location.origin });
};

/** Frees the held slot when the customer cancels at Stripe or checkout couldn't start. */
export const abandonDepositBooking = async (appointmentId: string) => {
  try {
    await invokeEdgeFunction("md-deposit-checkout", { action: "abandon", appointmentId });
  } catch (err) {
    console.error("Could not release held slot:", err);
  }
};

export const getDepositStatus = async (appointmentId: string): Promise<{ paid: boolean; released: boolean }> => {
  return invokeEdgeFunction("md-deposit-checkout", { action: "status", appointmentId }) as Promise<{ paid: boolean; released: boolean }>;
};

// Admin actions need the signed-in admin's session, not just the public anon key.
const invokeAdminDepositFunction = async (payload: Record<string, unknown>) => {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new Error("Please sign in again.");
  const response = await fetch(`${SUPABASE_URL}/functions/v1/md-deposit-admin`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${session.access_token}` },
    body: JSON.stringify(payload),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.error || "Request failed");
  return result;
};

/** Refunds the card payment through Stripe to the card that paid it. */
export const refundDepositViaStripe = (appointmentId: string) => invokeAdminDepositFunction({ action: "refund", appointmentId });

/** Turns the paid deposit into credit against the customer's next booking (matched by email). */
export const carryDepositAsCredit = (appointmentId: string) => invokeAdminDepositFunction({ action: "credit", appointmentId });

export const getDepositCreditBalance = (email: string): Promise<{ balance: number; expiresAt: string | null }> => invokeAdminDepositFunction({ action: "balance", email }) as Promise<{ balance: number; expiresAt: string | null }>;

export interface StripePayout {
  id: string;
  /** Pence actually sent to the bank, after fees and refunds. */
  amount: number;
  /** Unix seconds. */
  arrivalDate: number;
  status: "paid" | "pending" | "in_transit" | "canceled" | "failed";
  automatic: boolean;
}

export interface StripePayoutLine {
  id: string;
  kind: "payment" | "refund" | "other";
  /** Pence, negative for refunds. */
  amount: number;
  fee: number;
  created: number;
  ownerName: string | null;
  dogName: string | null;
  groomDate: string | null;
  locationId: string | null;
  matched: boolean;
  description: string;
}

/** Recent payouts from Rachel's Stripe account to her bank, plus what's still waiting to be paid out (pence). */
export const getStripePayouts = (): Promise<{ payouts: StripePayout[]; notPaidOut: number }> => invokeAdminDepositFunction({ action: "payouts" }) as Promise<{ payouts: StripePayout[]; notPaidOut: number }>;

/** Which deposits, refunds and fees make up one payout, matched to bookings. */
export const getStripePayoutLines = (payoutId: string): Promise<{ lines: StripePayoutLine[] }> => invokeAdminDepositFunction({ action: "payout", payoutId }) as Promise<{ lines: StripePayoutLine[] }>;

/** Tells the customer what happened to their deposit. Best effort: a failure never undoes the refund or credit. */
export const sendDepositOutcomeEmail = async (appointment: Appointment, outcome: "refunded" | "credit", amount: number, expiresAt?: string | null): Promise<boolean> => {
  try {
    const result = await invokeEdgeFunction("send-customer-email", {
      to: appointment.email,
      name: appointment.ownername,
      template: outcome === "refunded" ? "deposit-refunded" : "deposit-credit",
      dogName: appointment.dogname,
      amount,
      expiresAt: expiresAt ? new Date(expiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "",
    });
    return Boolean((result as any)?.success);
  } catch (err) {
    console.error("Deposit email failed:", err);
    return false;
  }
};
