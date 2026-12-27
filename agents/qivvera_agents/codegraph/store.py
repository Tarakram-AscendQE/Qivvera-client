"""Writes the code graph to the tenant's own Neo4j (P-17). Only indexing writes; agents read (graph_query.py).

Every node carries applicationId and graph: 'base:<sha>' for an application's base graph (default branch), or
'overlay:<evaluationId>' for the files a pull request changed. Callables (functions and methods) also carry the
label Callable, so calls, routes and table access link without knowing the kind.

The automation repository's graph (test-sources) is written by AutomationGraphStore with its own labels (AutoFile,
AutoCallable, AutoTest, …) and `automationOf` instead of applicationId: the filter every agent query uses cannot
match it (P-36).

Calls are matched by name (D7). A name with more than MAX_CALL_TARGETS candidates (get, map, send …) gets no edge,
so common names do not flood the graph with false links.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass
import re

from neo4j import Driver

from .parse import FileFacts, resolve_import

MAX_CALL_TARGETS = 5
SCHEMA = [
    'CREATE INDEX code_file IF NOT EXISTS FOR (n:File) ON (n.applicationId, n.graph, n.path)',
    'CREATE INDEX code_callable IF NOT EXISTS FOR (n:Callable) ON (n.applicationId, n.graph, n.qualifiedName)',
    'CREATE INDEX code_callable_name IF NOT EXISTS FOR (n:Callable) ON (n.applicationId, n.graph, n.name)',
    'CREATE INDEX code_class IF NOT EXISTS FOR (n:Class) ON (n.applicationId, n.graph, n.qualifiedName)',
    'CREATE INDEX code_table IF NOT EXISTS FOR (n:Table) ON (n.applicationId, n.graph, n.name)',
    'CREATE INDEX code_module IF NOT EXISTS FOR (n:Module) ON (n.applicationId, n.graph, n.name)',
    'CREATE INDEX code_route IF NOT EXISTS FOR (n:Route) ON (n.applicationId, n.graph, n.method, n.path)',
    'CREATE INDEX code_overlay IF NOT EXISTS FOR (n:Overlay) ON (n.applicationId, n.evaluationId)',
    'CREATE INDEX code_graph IF NOT EXISTS FOR (n:CodeGraph) ON (n.applicationId, n.graph)',
]


def base_graph(sha: str) -> str:
    return f'base:{sha}'


def overlay_graph(evaluation_id: str) -> str:
    return f'overlay:{evaluation_id}'


def automation_graph(sha: str) -> str:
    return f'automation:{sha}'


@dataclass(frozen=True)
class GraphCounts:
    files: int
    callables: int
    classes: int
    routes: int
    tables: int
    calls: int
    tests: int = 0


class CodeGraphStore:
    def __init__(self, driver: Driver, database: str = 'neo4j'):
        self.driver, self.database = driver, database

    def _q(self, cypher: str) -> str:
        return cypher

    def _write_more(self, work, params: dict, files: list[FileFacts]) -> int:
        """Anything else a graph holds, written in the same transaction; returns the number of tests."""
        return 0

    def ensure_schema(self) -> None:
        with self.driver.session(database=self.database) as session:
            for statement in SCHEMA:
                session.run(self._q(statement)).consume()

    def file_blobs(self, application_id: str, graph: str) -> dict[str, str]:
        with self.driver.session(database=self.database) as session:
            rows = session.run(self._q('MATCH (f:File {applicationId: $app, graph: $graph}) RETURN f.path AS path, f.blobSha AS blob'),
                               app=application_id, graph=graph)
            return {r['path']: r['blob'] for r in rows}

    def graph_exists(self, application_id: str, graph: str) -> bool:
        with self.driver.session(database=self.database) as session:
            return session.run(self._q('MATCH (g:CodeGraph {applicationId: $app, graph: $graph}) RETURN count(g) > 0 AS any'),
                               app=application_id, graph=graph).single()['any']

    def delete_graph(self, application_id: str, graph: str) -> None:
        with self.driver.session(database=self.database) as session:
            session.run(self._q('MATCH (n {applicationId: $app, graph: $graph}) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 2000 ROWS'),
                        app=application_id, graph=graph).consume()

    def callables(self, application_id: str, graph: str, exclude_paths: set[str]) -> list[tuple[str, str, str]]:
        """(name, qualifiedName, path) of every callable in a graph, except those in the given files."""
        with self.driver.session(database=self.database) as session:
            rows = session.run(self._q('MATCH (c:Callable {applicationId: $app, graph: $graph}) WHERE NOT c.path IN $excluded '
                               'RETURN c.name AS name, c.qualifiedName AS qn, c.path AS path'),
                               app=application_id, graph=graph, excluded=sorted(exclude_paths))
            return [(r['name'], r['qn'], r['path']) for r in rows]

    def write(self, application_id: str, graph: str, files: list[FileFacts], *, base: str | None = None,
              base_callables: list[tuple[str, str, str]] = (), base_paths: set[str] = frozenset(),
              overlay: dict | None = None) -> GraphCounts:
        """Replaces `graph` with these files. For an overlay, `base` names the base graph that calls and imports may
        point into (only for files the overlay does not replace), and `overlay` holds the Overlay node's details."""
        self.delete_graph(application_id, graph)
        own_paths = {f.path for f in files}
        candidates: dict[str, list[tuple[str, str]]] = defaultdict(list)   # name → [(graph, qualifiedName)]
        for f in files:
            for s in f.symbols:
                if s.kind in ('Function', 'Method'):
                    candidates[s.name].append((graph, s.qualified_name))
        for name, qualified, _path in base_callables:
            candidates[name].append((base, qualified))

        file_rows = [{'path': f.path, 'language': f.language, 'blobSha': f.blob_sha} for f in files]
        callables, classes, methods, calls, tables, routes, imports = [], [], [], [], [], [], []
        for f in files:
            by_name = {s.name: s.qualified_name for s in f.symbols if s.kind in ('Function', 'Method')}
            for s in f.symbols:
                row = {'path': f.path, 'name': s.name, 'qn': s.qualified_name, 'start': s.start_line, 'end': s.end_line,
                       'signature': s.signature, 'exported': s.exported}
                if s.kind == 'Class':
                    classes.append(row)
                    continue
                (methods if s.kind == 'Method' else callables).append({**row, 'cls': s.qualified_name.rsplit('.', 1)[0] if s.kind == 'Method' else None})
                for callee in sorted(s.calls):
                    targets = candidates.get(callee, [])
                    if 0 < len(targets) <= MAX_CALL_TARGETS:
                        calls += [{'from': s.qualified_name, 'toGraph': g, 'to': q} for g, q in targets if q != s.qualified_name]
                tables += [{'from': s.qualified_name, 'name': t, 'kind': 'READS'} for t in sorted(s.reads)]
                tables += [{'from': s.qualified_name, 'name': t, 'kind': 'WRITES'} for t in sorted(s.writes)]
            for route in f.routes:
                handler = route.handler if '#' in route.handler else by_name.get(route.handler)
                target_graph = graph
                if handler is None:
                    found = candidates.get(route.handler, [])
                    if len(found) == 1:
                        target_graph, handler = found[0]
                routes.append({'method': route.method, 'path': route.path, 'file': f.path, 'handler': handler, 'handlerGraph': target_graph})
            for spec in f.imports:
                kind, target = resolve_import(f.path, spec, own_paths | base_paths)
                imports.append({'from': f.path, 'kind': kind, 'target': target,
                                'targetGraph': graph if target in own_paths else base})

        params = {'app': application_id, 'graph': graph}
        with self.driver.session(database=self.database) as session:
            tests = 0

            def tx(work):
                work.run(self._q('UNWIND $rows AS r CREATE (:File {applicationId: $app, graph: $graph, path: r.path, language: r.language, blobSha: r.blobSha})'),
                         rows=file_rows, **params).consume()
                work.run(self._q('UNWIND $rows AS r MATCH (f:File {applicationId: $app, graph: $graph, path: r.path}) '
                         'CREATE (f)-[:DEFINES]->(:Class {applicationId: $app, graph: $graph, name: r.name, qualifiedName: r.qn, path: r.path, '
                         'startLine: r.start, endLine: r.end, exported: r.exported})'), rows=classes, **params).consume()
                work.run(self._q('UNWIND $rows AS r MATCH (f:File {applicationId: $app, graph: $graph, path: r.path}) '
                         'CREATE (f)-[:DEFINES]->(:Function:Callable {applicationId: $app, graph: $graph, name: r.name, qualifiedName: r.qn, path: r.path, '
                         'startLine: r.start, endLine: r.end, signature: r.signature, exported: r.exported})'), rows=callables, **params).consume()
                work.run(self._q('UNWIND $rows AS r MATCH (c:Class {applicationId: $app, graph: $graph, qualifiedName: r.cls}) '
                         'CREATE (c)-[:HAS]->(:Method:Callable {applicationId: $app, graph: $graph, name: r.name, qualifiedName: r.qn, path: r.path, '
                         'startLine: r.start, endLine: r.end, signature: r.signature, exported: r.exported})'), rows=methods, **params).consume()
                work.run(self._q('UNWIND $rows AS r MATCH (a:Callable {applicationId: $app, graph: $graph, qualifiedName: r.from}) '
                         'MATCH (b:Callable {applicationId: $app, graph: r.toGraph, qualifiedName: r.to}) CREATE (a)-[:CALLS]->(b)'),
                         rows=calls, **params).consume()
                work.run(self._q('UNWIND $rows AS r MERGE (t:Table {applicationId: $app, graph: $graph, name: r.name}) WITH t, r '
                         'MATCH (c:Callable {applicationId: $app, graph: $graph, qualifiedName: r.from}) '
                         'FOREACH (_ IN CASE WHEN r.kind = "READS" THEN [1] ELSE [] END | CREATE (c)-[:READS]->(t)) '
                         'FOREACH (_ IN CASE WHEN r.kind = "WRITES" THEN [1] ELSE [] END | CREATE (c)-[:WRITES]->(t))'),
                         rows=tables, **params).consume()
                work.run(self._q('UNWIND $rows AS r CREATE (route:Route {applicationId: $app, graph: $graph, method: r.method, path: r.path, file: r.file}) '
                         'WITH route, r WHERE r.handler IS NOT NULL '
                         'MATCH (h:Callable {applicationId: $app, graph: r.handlerGraph, qualifiedName: r.handler}) CREATE (route)-[:HANDLED_BY]->(h)'),
                         rows=routes, **params).consume()
                work.run(self._q('UNWIND [r IN $rows WHERE r.kind = "File"] AS r MATCH (a:File {applicationId: $app, graph: $graph, path: r.from}) '
                         'MATCH (b:File {applicationId: $app, graph: r.targetGraph, path: r.target}) MERGE (a)-[:IMPORTS]->(b)'),
                         rows=imports, **params).consume()
                work.run(self._q('UNWIND [r IN $rows WHERE r.kind = "Module"] AS r MATCH (a:File {applicationId: $app, graph: $graph, path: r.from}) '
                         'MERGE (m:Module {applicationId: $app, graph: $graph, name: r.target}) MERGE (a)-[:IMPORTS]->(m)'),
                         rows=imports, **params).consume()
                nonlocal tests
                tests = self._write_more(work, params, files)
                # A marker for every written graph, so a graph with no TypeScript/JavaScript files still exists.
                work.run(self._q('CREATE (:CodeGraph {applicationId: $app, graph: $graph, files: $files})'), files=len(file_rows), **params).consume()
                if overlay is not None:
                    work.run(self._q('CREATE (:Overlay {applicationId: $app, graph: $graph, evaluationId: $o.evaluationId, baseGraph: $o.baseGraph, '
                             'baseSha: $o.baseSha, headSha: $o.headSha, changedPaths: $o.changedPaths, removedPaths: $o.removedPaths})'),
                             o=overlay, **params).consume()
            session.execute_write(tx)
        return GraphCounts(files=len(file_rows), callables=len(callables) + len(methods), classes=len(classes),
                           routes=len(routes), tables=len({t['name'] for t in tables}), calls=len(calls), tests=tests)


LABELS = re.compile(r':(File|Class|Function|Method|Callable|Table|Route|Module|CodeGraph|Overlay)\b')


class AutomationGraphStore(CodeGraphStore):
    """The automation repository's code and tests, one graph per application: its current default branch."""

    def _q(self, cypher: str) -> str:
        cypher = LABELS.sub(r':Auto\1', cypher).replace('INDEX code_', 'INDEX auto_')
        return re.sub(r'\bapplicationId\b', 'automationOf', cypher)

    def ensure_schema(self) -> None:
        super().ensure_schema()
        with self.driver.session(database=self.database) as session:
            session.run('CREATE INDEX auto_test IF NOT EXISTS FOR (n:AutoTest) ON (n.automationOf, n.graph, n.path)').consume()

    def _write_more(self, work, params: dict, files: list[FileFacts]) -> int:
        tests = [{'path': f.path, 'title': t.title, 'fullTitle': t.full_title, 'tags': t.tags, 'annotations': t.annotations, 'modifier': t.modifier,
                  'start': t.start_line, 'end': t.end_line} for f in files for t in f.tests]
        work.run('UNWIND $rows AS r MATCH (f:AutoFile {automationOf: $app, graph: $graph, path: r.path}) '
                 'CREATE (f)-[:DEFINES]->(:AutoTest {automationOf: $app, graph: $graph, path: r.path, title: r.title, fullTitle: r.fullTitle, '
                 'tags: r.tags, annotations: r.annotations, modifier: r.modifier, startLine: r.start, endLine: r.end})', rows=tests, **params).consume()
        return len(tests)

    def keep_only(self, application_id: str, graph: str) -> None:
        with self.driver.session(database=self.database) as session:
            session.run('MATCH (n {automationOf: $app}) WHERE n.graph <> $graph CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 2000 ROWS',
                        app=application_id, graph=graph).consume()
