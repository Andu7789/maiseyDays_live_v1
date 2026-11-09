-- Customer deletes show up in the History tab alongside bookings.
--   customer_deleted: moved to Customers > Deleted (the normal Delete button)
--   customer_erased:  permanently deleted; a full copy of the customer and their dogs is
--                     kept so md_restore_customer() can put them back
--   customer_restored: back from the Deleted list, or from History after a permanent delete
-- Ordinary customer edits are not logged.

ALTER TABLE public.md_booking_history ADD COLUMN IF NOT EXISTS customer_id UUID;
CREATE INDEX IF NOT EXISTS md_booking_history_customer_idx ON public.md_booking_history (customer_id, changed_at DESC);

ALTER TABLE public.md_booking_history DROP CONSTRAINT IF EXISTS md_booking_history_action_check;
ALTER TABLE public.md_booking_history ADD CONSTRAINT md_booking_history_action_check
  CHECK (action IN ('created', 'updated', 'deleted', 'restored', 'save_failed', 'message_sent', 'customer_deleted', 'customer_erased', 'customer_restored'));

CREATE OR REPLACE FUNCTION public.md_log_customer_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row md_customers;
  v_action TEXT;
  v_details JSONB;
  v_dog_names TEXT[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Only restores are logged; brand new customers aren't part of the history.
    IF coalesce(current_setting('md.restoring', true), '') <> '1' THEN
      RETURN NEW;
    END IF;
    v_row := NEW;
    v_action := 'customer_restored';
    v_details := jsonb_build_object('from', 'permanent_delete');
  ELSIF TG_OP = 'DELETE' THEN
    v_row := OLD;
    v_action := 'customer_erased';
  ELSIF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    v_row := NEW;
    v_action := 'customer_deleted';
  ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    v_row := NEW;
    v_action := 'customer_restored';
    v_details := jsonb_build_object('from', 'deleted_list');
  ELSE
    RETURN NEW;
  END IF;

  -- Safety catch: if logging ever fails, skip it rather than block the customer change.
  BEGIN
    SELECT coalesce(array_agg(d.name ORDER BY d.name), '{}') INTO v_dog_names
      FROM md_dogs d WHERE d.customer_id = v_row.id;
    v_details := coalesce(v_details, '{}'::jsonb) || jsonb_build_object('dog_names', to_jsonb(v_dog_names));

    IF TG_OP = 'DELETE' THEN
      -- Dogs go with the customer (ON DELETE CASCADE) and bookings lose their link
      -- (ON DELETE SET NULL), so keep both for a restore. BEFORE DELETE, so they still exist here.
      v_details := v_details || jsonb_build_object(
        'dogs', (SELECT coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) FROM md_dogs d WHERE d.customer_id = OLD.id),
        'appointment_ids', (SELECT coalesce(jsonb_agg(a.id), '[]'::jsonb) FROM appointments a WHERE a.customer_id = OLD.id)
      );
    END IF;

    INSERT INTO md_booking_history (customer_id, action, actor, old_row, new_row, details, search_text)
    VALUES (
      v_row.id,
      v_action,
      md_booking_actor(),
      -- The full row is only needed to undo a permanent delete; otherwise the name and contact details are enough.
      CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) END,
      CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE jsonb_build_object('id', v_row.id, 'ownername', v_row.ownername, 'phone', v_row.phone, 'email', v_row.email) END,
      v_details,
      lower(concat_ws(' ', v_row.ownername, v_row.phone, v_row.email, array_to_string(v_dog_names, ' ')))
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'md_booking_history customer logging skipped: %', SQLERRM;
  END;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_md_customer_history_delete ON public.md_customers;
CREATE TRIGGER trg_md_customer_history_delete
  BEFORE DELETE ON public.md_customers
  FOR EACH ROW EXECUTE FUNCTION public.md_log_customer_change();

-- AFTER INSERT so a restored customer exists before their dogs are put back.
DROP TRIGGER IF EXISTS trg_md_customer_history_write ON public.md_customers;
CREATE TRIGGER trg_md_customer_history_write
  AFTER INSERT OR UPDATE ON public.md_customers
  FOR EACH ROW EXECUTE FUNCTION public.md_log_customer_change();

-- Puts a permanently deleted customer back (same id, not in the Deleted list), with their
-- dogs, and re-links the bookings that lost their customer when it was deleted.
CREATE OR REPLACE FUNCTION public.md_restore_customer(p_history_id BIGINT)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old JSONB;
  v_details JSONB;
  v_id UUID;
BEGIN
  IF coalesce(auth.role(), '') <> 'authenticated' THEN
    RAISE EXCEPTION 'Only the admin can restore customers.';
  END IF;

  SELECT old_row, details INTO v_old, v_details
    FROM md_booking_history
    WHERE id = p_history_id AND action = 'customer_erased';
  IF v_old IS NULL THEN
    RAISE EXCEPTION 'That history entry is not a permanently deleted customer.';
  END IF;

  v_id := (v_old ->> 'id')::uuid;
  IF EXISTS (SELECT 1 FROM md_customers WHERE id = v_id) THEN
    RAISE EXCEPTION 'This customer is already back.';
  END IF;

  PERFORM set_config('md.restoring', '1', true);
  INSERT INTO md_customers
    SELECT * FROM jsonb_populate_record(NULL::md_customers, v_old || jsonb_build_object('deleted_at', NULL, 'updated_at', now()));
  PERFORM set_config('md.restoring', '', true);

  INSERT INTO md_dogs
    SELECT * FROM jsonb_populate_recordset(NULL::md_dogs, coalesce(v_details -> 'dogs', '[]'::jsonb))
    ON CONFLICT (id) DO NOTHING;

  -- Only bookings still unlinked; never steal one that has since been linked to someone else.
  UPDATE appointments SET customer_id = v_id
    WHERE customer_id IS NULL
      AND id IN (SELECT (jsonb_array_elements_text(coalesce(v_details -> 'appointment_ids', '[]'::jsonb)))::uuid);

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.md_restore_customer(BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.md_restore_customer(BIGINT) TO authenticated;
REVOKE ALL ON FUNCTION public.md_log_customer_change() FROM PUBLIC, anon, authenticated;
