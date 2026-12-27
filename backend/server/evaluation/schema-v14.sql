-- Obligation-workflow add-on, version 14: the verification plan, the fourth step of verifying a frozen set
-- (spec/verification-workflow/SPEC-verification-plan.md). Additive: nothing existing is changed or removed.
--
-- A coverage check keeps every test it read, not only the ones it matched: a person can then add a test to a plan by name, and
-- the plan can find the environment check. NULL means "not recorded" (a check made before this, or with too many tests to
-- list); it is never filled in later. It is written with the check's end, which its trigger makes final.
ALTER TABLE coverage_checks ADD COLUMN IF NOT EXISTS test_list TEXT
  CHECK (test_list IS NULL OR jsonb_typeof(test_list::jsonb) = 'array');

-- A pinned policy obligation keeps the check its policy names for it and the policy's severity, as the files write them.
-- NULL means "not recorded" (a round from before this); '' means the policy names none. Never filled in later: rows are final.
ALTER TABLE policy_mapping_policies ADD COLUMN IF NOT EXISTS verifier TEXT CHECK (verifier IS NULL OR char_length(verifier) <= 100);
ALTER TABLE policy_mapping_policies ADD COLUMN IF NOT EXISTS check_name TEXT CHECK (check_name IS NULL OR char_length(check_name) <= 200);
ALTER TABLE policy_mapping_policies ADD COLUMN IF NOT EXISTS severity TEXT CHECK (severity IS NULL OR char_length(severity) <= 50);
