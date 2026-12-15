-- Obligation-workflow add-on, version 7: review notifications in both directions (spec/obligation-workflow/SPEC-review-notifications.md).
-- Additive: only the list of notification kinds a row may carry grows. No row, column or grant changes.
--
--   OBLIGATION_ACCEPTED / OBLIGATION_REJECTED  a Policy Authority decided; the proposing Author is told
--   OBLIGATION_WITHDRAWN                       an Author took an obligation back from review; the Policy Authorities are told
--   SPECULATION_READY                          publish found ideas the Critic kept; the person who asked for the evaluation is told
--
-- Version 6 declared the list as an unnamed CHECK on the column, so the constraint is found in the catalogue (the one
-- that guards only `kind`) instead of being guessed by name. Running this file again leaves exactly one such constraint.
DO $$
DECLARE existing TEXT;
BEGIN
  FOR existing IN
    SELECT c.conname FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'notifications'::regclass AND c.contype = 'c' AND array_length(c.conkey, 1) = 1 AND a.attname = 'kind'
  LOOP
    EXECUTE format('ALTER TABLE notifications DROP CONSTRAINT %I', existing);
  END LOOP;
END $$;

ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN (
  'REVIEW_WAITING', 'CLARIFICATION_ASKED', 'CLARIFICATION_ANSWERED', 'SET_FROZEN',
  'OBLIGATION_ACCEPTED', 'OBLIGATION_REJECTED', 'OBLIGATION_WITHDRAWN', 'SPECULATION_READY'));
