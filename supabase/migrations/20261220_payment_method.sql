-- How the customer paid the actual price charged for a booking: 'cash' or 'card'.
-- NULL means not recorded yet. Used by the dashboard's cash/card revenue split.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS payment_method text;
ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_payment_method_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_payment_method_check
  CHECK (payment_method IS NULL OR payment_method IN ('cash', 'card'));
