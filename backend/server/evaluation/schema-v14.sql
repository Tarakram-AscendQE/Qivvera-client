-- Obligation-workflow add-on, version 14: the verification plan, the fourth step of verifying a frozen set
-- (spec/verification-workflow/SPEC-verification-plan.md). Additive: nothing existing is changed or removed.
--
-- A coverage check keeps every test it read, not only the ones it matched: a person can then add a test to a plan by name, and
-- the plan can find the environment check. NULL means "not recorded" (a check made before this, or with too many tests to
-- list); it is never filled in later. It is written with the check's end, which its trigger makes final.
ALTER TABLE coverage_checks ADD COLUMN IF NOT EXISTS test_list TEXT
  CHECK (test_list IS NULL OR jsonb_typeof(test_list::jsonb) = 'array');
