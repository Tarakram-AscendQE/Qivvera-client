"""TypeScript/JavaScript facts for the code graph (D7: tree-sitter; name-based call matching is enough for the MVP).

From one file it finds: functions (declarations, and arrow or function expressions bound to a name), classes and
their methods, calls made inside each, imports (import, export-from and require), Express/Fastify-style route
registrations, and tables named in SQL strings. Code that runs outside any function belongs to '<module>'.

Source text is untrusted. Parsing never executes it, and every value kept is length-capped.
"""
from __future__ import annotations

import posixpath
import re
from dataclasses import dataclass, field

import tree_sitter_javascript as tsjs
import tree_sitter_typescript as tsts
from tree_sitter import Language, Node, Parser

LANGUAGES = {
    'typescript': Language(tsts.language_typescript()),
    'tsx': Language(tsts.language_tsx()),
    'javascript': Language(tsjs.language()),
}
EXTENSIONS = {'.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript', '.tsx': 'tsx',
              '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript'}
SKIPPED_DIRS = frozenset({'node_modules', 'dist', 'build', 'coverage', '.git', 'vendor', '.next', 'out'})
MAX_FILE_BYTES = 512 * 1024
HTTP_METHODS = frozenset({'get', 'post', 'put', 'patch', 'delete', 'all', 'options', 'head'})
WRAPPER_VERBS = frozenset({'GET', 'POST', 'PUT', 'PATCH', 'DELETE'})   # as written when passed to a wrapper client
MODULE = '<module>'

SQL_START = re.compile(r'^\s*(?:SELECT|WITH|INSERT|UPDATE|DELETE)\b', re.IGNORECASE)
# Possessive (*+, ?+): a name never shrinks to slip past the "not a function call" check (unnest( → unnes).
NAME = r'"?([A-Za-z_][A-Za-z0-9_]*+)"?(?:\s*\.\s*"?([A-Za-z_][A-Za-z0-9_]*+)"?)?+'
READS = re.compile(r'\b(?:FROM|JOIN)\s+' + NAME + r'(?!\s*\()', re.IGNORECASE)
WRITES = re.compile(r'\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+' + NAME, re.IGNORECASE)
ROW_LOCK = re.compile(r'\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b', re.IGNORECASE)   # "FOR UPDATE OF x" is not an update of "of"
NOT_TABLES = frozenset({'select', 'lateral', 'unnest', 'only', 'set', 'values', 'jsonb_to_recordset', 'generate_series'})


@dataclass
class Symbol:
    kind: str                 # Function | Class | Method
    name: str
    qualified_name: str
    start_line: int
    end_line: int
    signature: str = ''
    exported: bool = False
    calls: set[str] = field(default_factory=set)
    reads: set[str] = field(default_factory=set)
    writes: set[str] = field(default_factory=set)
    requests: set[str] = field(default_factory=set)      # 'METHOD /path' of the HTTP calls it makes


@dataclass
class Route:
    method: str
    path: str
    handler: str              # qualified name of the handling symbol in this file, or a bare name to find by name


@dataclass
class TestCase:
    """One test in an automation repository (Playwright style: test(...) inside test.describe(...))."""
    title: str
    full_title: str           # the titles of the describe blocks around it, then its own
    tags: list[str]
    annotations: list[str]    # 'type:description', for example the Xray key
    start_line: int
    end_line: int
    modifier: str = ''        # 'skip', 'fixme' or 'fail': the test does not run as written (its own or its group's)
    calls: list[str] = field(default_factory=list)       # names of what its own body calls, for example a helper
    requests: list[str] = field(default_factory=list)    # 'METHOD /path' of the HTTP calls in its own body


@dataclass
class FileFacts:
    path: str
    language: str
    blob_sha: str
    symbols: list[Symbol] = field(default_factory=list)
    imports: list[str] = field(default_factory=list)
    routes: list[Route] = field(default_factory=list)
    tests: list[TestCase] = field(default_factory=list)


def language_of(path: str) -> str | None:
    """The grammar for a path, or None for files the code graph skips (other languages, .d.ts, minified, vendored)."""
    parts = path.split('/')
    if any(part in SKIPPED_DIRS for part in parts[:-1]):
        return None
    name = parts[-1]
    if name.endswith('.d.ts') or name.endswith('.min.js'):
        return None
    return EXTENSIONS.get(posixpath.splitext(name)[1])


def _text(node: Node | None, limit: int = 300) -> str:
    return node.text.decode('utf-8', errors='replace')[:limit] if node is not None else ''


def _string_value(node: Node) -> str | None:
    if node.type == 'string':
        return ''.join(_text(c, 2000) for c in node.named_children if c.type in ('string_fragment', 'escape_sequence'))
    if node.type == 'template_string':
        return _text(node, 4000).strip('`')
    return None


def _joined(node: Node) -> str:
    """A path as written, with ':param' for each part only known when the test runs."""
    if node.type == 'string':
        return _string_value(node) or ''
    if node.type == 'template_string':
        return ''.join(':param' if c.type == 'template_substitution' else _text(c, 2000)
                       for c in node.named_children if c.type in ('string_fragment', 'escape_sequence', 'template_substitution'))
    if node.type == 'binary_expression' and _text(node.child_by_field_name('operator'), 3) == '+':
        return _joined(node.child_by_field_name('left')) + _joined(node.child_by_field_name('right'))
    return ':param'


def request_path(node: Node) -> str | None:
    """'/api/things/:param' from a URL argument, without base address or query; None when it is not clearly a path."""
    value = _joined(node)
    value = re.sub(r'^https?://[^/]*', '', value)
    if value.startswith(':param/'):              # `${BASE_URL}/api/...`
        value = value[len(':param'):]
    value = re.split(r'[?#]', value, maxsplit=1)[0]
    if not value.startswith('/') or len(value) > 300:
        return None
    segments = [':param' if ':param' in part else part for part in value.split('/') if part]
    return '/' + '/'.join(segments)


def _arguments(node: Node) -> list[Node]:
    args = node.child_by_field_name('arguments')
    return [a for a in args.named_children if a.type != 'comment'] if args is not None else []


def _request(node: Node) -> str | None:
    """'POST /path' for request.post('/path', ...), fetch('/path', { method }), or a client of the code's own that is given both
    as arguments: vp.call(user, 'POST', '/path')."""
    function = node.child_by_field_name('function')
    arguments = _arguments(node)
    if function is None or not arguments:
        return None
    if function.type == 'member_expression':
        name = _text(function.child_by_field_name('property'), 20)
    else:
        name = _text(function, 20)
    if name == 'fetch':
        options = [v for a in arguments[1:] if a.type == 'object' for v in _property(a, 'method')]
        method = (_string_value(options[0]) if options else 'GET') or ''
    elif function.type == 'member_expression' and name in HTTP_METHODS - {'all'}:
        method = name
    else:
        method = None
    if method and (path := request_path(arguments[0])):
        return f'{method.upper()[:10]} {path}'
    for first, second in zip(arguments, arguments[1:]):
        if first.type == 'string' and (verb := _string_value(first)) in WRAPPER_VERBS and (path := request_path(second)):
            return f'{verb} {path}'
    return None


def _reach(node: Node) -> tuple[set[str], set[str]]:
    """(names called, requests made) anywhere inside a node."""
    calls, requests, pending = set(), set(), [node]
    while pending:
        current = pending.pop()
        if current.type == 'call_expression':
            _, name = _callee(current)
            if name:
                calls.add(name)
            if request := _request(current):
                requests.add(request)
        pending.extend(current.named_children)
    return calls, requests


def tables_in(sql_text: str) -> tuple[set[str], set[str]]:
    """(read tables, written tables) named in a string that starts like SQL. Schema-qualified names keep the schema."""
    if not SQL_START.match(sql_text):
        return set(), set()
    sql_text = ROW_LOCK.sub(' ', sql_text)

    def names(pattern):
        found = set()
        for match in pattern.finditer(sql_text):
            name = f'{match.group(1)}.{match.group(2)}' if match.group(2) else match.group(1)
            if name.lower() not in NOT_TABLES:
                found.add(name.lower()[:120])
        return found
    writes = names(WRITES)
    reads = names(READS) - {m for m in writes if re.search(r'\bDELETE\s+FROM\s+"?' + re.escape(m), sql_text, re.IGNORECASE)}
    return reads, writes


def parse_file(path: str, source: bytes, blob_sha: str) -> FileFacts | None:
    language = language_of(path)
    if language is None or len(source) > MAX_FILE_BYTES:
        return None
    tree = Parser(LANGUAGES[language]).parse(source)
    facts = FileFacts(path=path, language=language, blob_sha=blob_sha)
    module = Symbol('Function', MODULE, f'{path}#{MODULE}', 1, tree.root_node.end_point[0] + 1)
    _walk(tree.root_node, facts, module, cls=None)
    _tests(tree.root_node, facts, titles=(), tags=frozenset(), modifier='')
    if module.calls or module.reads or module.writes or module.requests:
        facts.symbols.insert(0, module)
    return facts


TEST_CALLS = frozenset({'test', 'it', 'test.only', 'test.skip', 'test.fixme', 'test.fail', 'test.slow', 'it.only', 'it.skip'})
DESCRIBE_CALLS = frozenset(f'{root}{suffix}' for root in ('test.describe', 'describe')
                           for suffix in ('', '.only', '.skip', '.fixme', '.serial', '.parallel', '.serial.only', '.parallel.only'))
FUNCTIONS = ('arrow_function', 'function_expression', 'function', 'generator_function')
TAG = re.compile(r'(?<![\w@])@[A-Za-z][\w:.-]*')


def _dotted(node: Node | None) -> str | None:
    """'test.describe.serial' for that callee; None for anything that is not a plain chain of names."""
    if node is None:
        return None
    if node.type == 'identifier':
        return _text(node, 100)
    if node.type == 'member_expression':
        obj = _dotted(node.child_by_field_name('object'))
        return f'{obj}.{_text(node.child_by_field_name("property"), 100)}' if obj else None
    return None


def _property(node: Node, name: str) -> list[Node]:
    """The values of one key of an object literal; a list value gives its items."""
    for pair in node.named_children:
        key = pair.child_by_field_name('key') if pair.type == 'pair' else None
        if key is not None and _text(key, 100).strip('\'"') == name:
            value = pair.child_by_field_name('value')
            return list(value.named_children) if value.type == 'array' else [value]
    return []


def _details(arguments: list[Node]) -> tuple[set[str], list[str]]:
    """Tags and annotations of the details object: test('t', { tag, annotation }, fn)."""
    tags, annotations = set(), []
    for argument in (a for a in arguments if a.type == 'object'):
        tags |= {tag[:100] for value in _property(argument, 'tag') if (tag := _string_value(value))}
        for value in _property(argument, 'annotation'):
            if value.type == 'object':
                kind, description = ([_string_value(v) for v in _property(value, key)] for key in ('type', 'description'))
                if kind and kind[0]:
                    annotations.append(f'{kind[0]}:{(description[0] if description else None) or ""}'[:300])
    return tags, annotations


def _modifier(callee: str) -> str:
    return next((part for part in callee.split('.') if part in ('skip', 'fixme', 'fail')), '')


def _tests(node: Node, facts: FileFacts, *, titles: tuple[str, ...], tags: frozenset[str], modifier: str) -> None:
    if node.type == 'call_expression':
        callee = _dotted(node.child_by_field_name('function'))
        args = node.child_by_field_name('arguments')
        arguments = [a for a in args.named_children if a.type != 'comment'] if args is not None else []
        # A title and a function: this leaves out test.skip(condition, reason) inside a test's body.
        title = _string_value(arguments[0]) if arguments else None
        if title is not None and any(a.type in FUNCTIONS for a in arguments[1:]):
            own_tags, annotations = _details(arguments[1:])
            own_tags |= set(TAG.findall(title))
            if callee in TEST_CALLS:
                body = next(a for a in arguments[1:] if a.type in FUNCTIONS)
                calls, requests = _reach(body)
                facts.tests.append(TestCase(title[:500], ' > '.join((*titles, title))[:1000], sorted(tags | own_tags), annotations,
                                            node.start_point[0] + 1, node.end_point[0] + 1, modifier or _modifier(callee),
                                            sorted(calls), sorted(requests)))
                return
            if callee in DESCRIBE_CALLS:
                titles, tags, modifier = (*titles, title[:500]), tags | own_tags, modifier or _modifier(callee)
    for child in node.named_children:
        _tests(child, facts, titles=titles, tags=tags, modifier=modifier)


def _exported(node: Node) -> bool:
    parent = node.parent
    while parent is not None and parent.type in ('lexical_declaration', 'variable_declaration', 'variable_declarator'):
        parent = parent.parent
    return parent is not None and parent.type == 'export_statement'


def _new_symbol(facts: FileFacts, kind: str, name: str, node: Node, qualified: str, params: Node | None) -> Symbol:
    symbol = Symbol(kind, name[:200], f'{facts.path}#{qualified}'[:500], node.start_point[0] + 1, node.end_point[0] + 1,
                    signature=_text(params), exported=_exported(node))
    facts.symbols.append(symbol)
    return symbol


def _callee(node: Node) -> tuple[str | None, str | None]:
    """(object name, called name) of a call: foo() → (None, 'foo'); router.post() → ('router', 'post')."""
    function = node.child_by_field_name('function')
    if function is None:
        return None, None
    if function.type == 'identifier':
        return None, _text(function, 200)
    if function.type == 'member_expression':
        obj, prop = function.child_by_field_name('object'), function.child_by_field_name('property')
        return (_text(obj, 200) if obj is not None and obj.type in ('identifier', 'this') else None), _text(prop, 200)
    return None, None


def _walk(node: Node, facts: FileFacts, current: Symbol, cls: str | None) -> None:
    kind = node.type
    if kind in ('function_declaration', 'generator_function_declaration'):
        name = _text(node.child_by_field_name('name'), 200) or '<anonymous>'
        current = _new_symbol(facts, 'Function', name, node, name, node.child_by_field_name('parameters'))
    elif kind in ('class_declaration', 'abstract_class_declaration', 'class') and node.is_named:
        name = _text(node.child_by_field_name('name'), 200) or '<anonymous class>'
        _new_symbol(facts, 'Class', name, node, name, None)
        for child in node.children:
            _walk(child, facts, current, name)
        return
    elif kind == 'method_definition' and cls is not None:
        name = _text(node.child_by_field_name('name'), 200)
        current = _new_symbol(facts, 'Method', name, node, f'{cls}.{name}', node.child_by_field_name('parameters'))
    elif kind == 'variable_declarator':
        value = node.child_by_field_name('value')
        if value is not None and value.type in ('arrow_function', 'function_expression', 'function', 'generator_function'):
            name = _text(node.child_by_field_name('name'), 200)
            symbol = _new_symbol(facts, 'Function', name, node, name, value.child_by_field_name('parameters'))
            symbol.exported = _exported(node)
            for child in value.children:
                _walk(child, facts, symbol, cls)
            return
    elif kind in ('import_statement', 'export_statement'):
        source = node.child_by_field_name('source')
        if source is not None and (spec := _string_value(source)):
            facts.imports.append(spec[:300])
    elif kind == 'call_expression':
        if request := _request(node):
            current.requests.add(request)
        obj, name = _callee(node)
        args = node.child_by_field_name('arguments')
        arguments = [a for a in args.named_children if a.type != 'comment'] if args is not None else []
        if name == 'require' and obj is None and arguments and (spec := _string_value(arguments[0])):
            facts.imports.append(spec[:300])
            return
        if name and name.lower() in HTTP_METHODS and obj is not None and len(arguments) >= 2:
            route_path = _string_value(arguments[0])
            if route_path and route_path.startswith('/'):
                # A route registration, not a call worth a CALLS edge: the handler gets HANDLED_BY instead.
                _route(facts, name.upper(), route_path[:300], arguments[-1], current, cls)
                for argument in arguments[1:-1]:
                    _walk(argument, facts, current, cls)
                return
        if name:
            current.calls.add(name)
    elif kind in ('string', 'template_string'):
        value = _string_value(node)
        if value:
            reads, writes = tables_in(value)
            current.reads |= reads
            current.writes |= writes
    for child in node.children:
        _walk(child, facts, current, cls)


def _route(facts: FileFacts, method: str, path: str, handler: Node, current: Symbol, cls: str | None) -> None:
    if handler.type in ('arrow_function', 'function_expression', 'function'):
        label = f'{method} {path}'
        symbol = _new_symbol(facts, 'Function', label, handler, label, handler.child_by_field_name('parameters'))
        for child in handler.children:
            _walk(child, facts, symbol, cls)
        facts.routes.append(Route(method, path, symbol.qualified_name))
        return
    if handler.type == 'identifier':
        facts.routes.append(Route(method, path, _text(handler, 200)))
    elif handler.type == 'member_expression':
        facts.routes.append(Route(method, path, _text(handler.child_by_field_name('property'), 200)))
    else:
        _walk(handler, facts, current, cls)


def resolve_import(from_path: str, spec: str, known_paths: set[str]) -> tuple[str, str]:
    """('File', path) for a relative import that matches a known file, else ('Module', package name)."""
    if spec.startswith('.'):
        base = posixpath.normpath(posixpath.join(posixpath.dirname(from_path), spec))
        stem, ext = posixpath.splitext(base)
        candidates = [base] if ext in EXTENSIONS else []
        if ext in ('.js', '.mjs', '.cjs', '.jsx'):  # TypeScript ESM imports name the emitted .js file
            candidates += [stem + e for e in ('.ts', '.tsx', '.mts', '.cts')]
        candidates += [base + e for e in EXTENSIONS] + [f'{base}/index{e}' for e in EXTENSIONS]
        for candidate in candidates:
            if candidate in known_paths:
                return 'File', candidate
        return 'Module', spec[:200]
    parts = spec.split('/')
    return 'Module', ('/'.join(parts[:2]) if spec.startswith('@') else parts[0])[:200]
