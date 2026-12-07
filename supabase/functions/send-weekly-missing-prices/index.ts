import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

// Monday morning email: completed grooms from the last 7 days that still have no actual price.
// Schedule it with an external cron (see setup-auto-sync-cron.md), Mondays at 08:00 UK time.

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const toISODate = (d: Date) => d.toISOString().slice(0, 10);

const formatDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("APP_SERVICE_ROLE_KEY") || "";
    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    if (!supabaseUrl || !serviceRoleKey) return json({ success: false, error: "Missing Supabase credentials" });
    if (!resendApiKey) return json({ success: false, error: "RESEND_API_KEY missing" });

    const supabase = createClient(supabaseUrl, serviceRoleKey);

    const { data: settings } = await supabase.from("admin_notification_settings").select("reminder_email").eq("id", 1).single();
    const to = settings?.reminder_email;
    if (!to) return json({ success: false, error: "No reminder_email in admin_notification_settings" });
    // Optional extra recipients, comma separated, set with: supabase secrets set WEEKLY_PRICES_EXTRA_TO=a@b.com,c@d.com
    const recipients = [to, ...(Deno.env.get("WEEKLY_PRICES_EXTRA_TO") || "").split(",")].map((e) => e.trim()).filter((e, i, all) => e && all.indexOf(e) === i);

    // The 7 days before today, so a Monday run covers last Monday to Sunday.
    const today = new Date();
    const from = new Date(today);
    from.setUTCDate(today.getUTCDate() - 7);
    const fromStr = toISODate(from);
    const todayStr = toISODate(today);

    const [{ data: rows, error }, { data: catalog }] = await Promise.all([
      supabase
        .from("appointments")
        .select("id, ownername, dogname, serviceid, completed_at, number_of_dogs")
        .eq("booking_status", "completed")
        .eq("missed", false)
        .is("actual_price", null)
        .neq("serviceid", "personal")
        .gte("completed_at", `${fromStr}T00:00:00Z`)
        .lt("completed_at", `${todayStr}T00:00:00Z`)
        .order("completed_at", { ascending: true }),
      supabase.from("service_catalog").select("id, name, price"),
    ]);
    if (error) throw new Error(`Database error: ${error.message}`);

    if (!rows || rows.length === 0) {
      return json({ success: true, sent: 0, message: "Nothing missing a price" });
    }

    const services = new Map((catalog || []).map((s: any) => [s.id, s]));
    const lines = rows.map((r: any) => {
      const svc: any = services.get(r.serviceid);
      const est = svc && Number(svc.price) ? `£${Math.round(Number(svc.price) * (r.number_of_dogs || 1))}` : "";
      return `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;">${escapeHtml(formatDate(String(r.completed_at).slice(0, 10)))}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;"><strong>${escapeHtml(r.dogname || "")}</strong></td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;">${escapeHtml(r.ownername || "")}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;">${escapeHtml(svc?.name || r.serviceid || "")}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;">${est}</td>
      </tr>`;
    });

    const count = rows.length;
    const html = `<div style="font-family:Arial,sans-serif;color:#1e293b;max-width:640px;">
      <h2 style="margin:0 0 8px;">Prices to add from last week</h2>
      <p>${count} groom${count !== 1 ? "s" : ""} from ${escapeHtml(formatDate(fromStr))} to ${escapeHtml(formatDate(toISODate(new Date(today.getTime() - 86400000))))} ${count !== 1 ? "have" : "has"} no price recorded yet. Until you add one, your earnings use the estimate shown.</p>
      <table style="border-collapse:collapse;width:100%;font-size:14px;">
        <thead><tr style="background:#f1f5f9;text-align:left;">
          <th style="padding:8px 12px;">Date</th><th style="padding:8px 12px;">Dog</th><th style="padding:8px 12px;">Owner</th><th style="padding:8px 12px;">Service</th><th style="padding:8px 12px;">Estimate</th>
        </tr></thead>
        <tbody>${lines.join("")}</tbody>
      </table>
      <p style="margin-top:20px;"><a href="https://maiseydays.com/admin" style="background:#059669;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:bold;">Open the dashboard</a></p>
      <p style="font-size:12px;color:#475569;">Add them under Record Missing Prices on the Dashboard tab.</p>
    </div>`;

    const fromAddress = Deno.env.get("INTAKE_FROM_EMAIL") || "Maisey Days Dog Grooming <onboarding@resend.dev>";
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: fromAddress, to: recipients, subject: `${count} groom${count !== 1 ? "s" : ""} from last week need a price`, html }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return json({ success: false, error: data?.message || `Resend returned status ${response.status}` });

    await supabase.from("admin_notification_log").insert([
      { notification_type: "weekly-missing-prices", destination: recipients.join(", "), payload: { count, from: fromStr }, success: true },
    ]);

    return json({ success: true, sent: 1, count });
  } catch (error) {
    console.error("send-weekly-missing-prices error:", error);
    return json({ success: false, error: String(error) });
  }
});
