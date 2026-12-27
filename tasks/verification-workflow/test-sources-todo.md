# test-sources — tasks

Spec: spec/verification-workflow/SPEC-test-sources.md. Each task: failing test first, then code, then commit.

- [x] 1. Parser records tests (title, describe path, tags, annotations, lines). Verify: agents/tests/test_codegraph.py
- [x] 2. Automation graph store, isolated from agent queries. Verify: agents/tests/test_codegraph.py (real Neo4j)
- [x] 3. Index job AUTOMATION_GRAPH in the agents service; not during Evaluate. Verify: test_indexing.py, test_index_api.py
- [x] 4. Schema 12 and the backend (connection, token, targets). Verify: backend indexing tests, cross-tenant negative
- [ ] 5. Index panel label and docs. Verify: frontend tests, build
- [ ] 6. A run by hand against a real automation repository (needs one connected; ask the user)
