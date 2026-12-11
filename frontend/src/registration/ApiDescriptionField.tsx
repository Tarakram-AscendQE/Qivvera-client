import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';

/**
 * The development repository's API description (OpenAPI): an uploaded file or pasted text. Either way a copy is saved
 * with the application and indexed. (The server still accepts an `apiSpecPath`, so applications registered with a path
 * in the repository keep working, but the form no longer offers it.)
 *
 * Only the selected source is sent (see `apiSpecFrom` in RegistrationPage). The server checks the document again and
 * is the authority; the checks here only say early what it would refuse. The document text is not secret, so it may
 * live in React state, but it is never echoed back by the server.
 */

export type ApiSpecSource = 'UPLOAD' | 'TEXT';

/** An uploaded file that passed the checks below. */
export interface LoadedSpec {
  readonly name: string;
  readonly text: string;
  readonly bytes: number;
  readonly version: string;
}

/** The server's limit (backend/server/evaluation/integrations.mjs). */
export const API_SPEC_MAX_BYTES = 512 * 1024;
const FILE_TYPES = '.yaml,.yml,.json,application/json,application/yaml,application/x-yaml,text/yaml,text/x-yaml';
// A top-level `openapi:` or `swagger:` key, in YAML or JSON (also minified JSON). Same rule as the server.
const OPENAPI_DECLARATION = /(?:^|[{,])[ \t]*["']?(openapi|swagger)["']?[ \t]*:[ \t]*["']?([0-9]+(?:\.[0-9]+){0,2})/m;

/** 'OpenAPI 3.0.3' or 'Swagger 2.0' when the text declares it, else null. */
export function openApiVersion(text: string): string | null {
  const match = OPENAPI_DECLARATION.exec(text);
  return match ? `${match[1] === 'swagger' ? 'Swagger' : 'OpenAPI'} ${match[2]}` : null;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const UPLOAD_ICON = <><path d="M12 15V4M7.5 8.5 12 4l4.5 4.5" /><path d="M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4" /></>;
const DOCUMENT_ICON = <><path d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" /><path d="M14 3v4h4M9 13h6M9 17h4" /></>;
const SOURCES: readonly { readonly value: ApiSpecSource; readonly label: string; readonly icon: ReactNode }[] = [
  { value: 'UPLOAD', label: 'Upload a file', icon: UPLOAD_ICON },
  { value: 'TEXT', label: 'Paste text', icon: <><path d="M4 6h16M4 10h16M4 14h10M4 18h7" /></> },
];

function Icon({ children }: { children: ReactNode }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">{children}</svg>;
}

export function ApiDescriptionField({ failureIds, upload, onUpload, onChange }: {
  /** The development repository's failed check, linked to the active control. */
  failureIds: readonly string[];
  upload: LoadedSpec | null;
  onUpload: (spec: LoadedSpec | null) => void;
  /** Any change the form's input event does not see (a dropped or removed file): the last check is out of date. */
  onChange: () => void;
}) {
  const [source, setSource] = useState<ApiSpecSource>('UPLOAD');
  const [pasted, setPasted] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const dropzone = useRef<HTMLButtonElement>(null);
  const replace = useRef<HTMLButtonElement>(null);
  // The control that had focus (the drop zone, or Remove) goes away when a file is added or removed: focus moves to its successor.
  const focusAfter = useRef<'replace' | 'dropzone' | null>(null);
  useEffect(() => {
    const target = focusAfter.current === 'replace' ? replace.current : focusAfter.current === 'dropzone' ? dropzone.current : null;
    focusAfter.current = null;
    target?.focus();
  }, [upload]);
  const failed = failureIds.length > 0;
  const describe = (...ids: readonly string[]) => [...ids, ...failureIds].join(' ') || undefined;

  async function load(file: File | undefined) {
    if (!file) return;
    const refuse = (message: string) => setUploadError(message);
    if (!/\.(?:ya?ml|json)$/i.test(file.name)) return refuse(`${file.name} is not a .yaml, .yml or .json file.`);
    if (file.size > API_SPEC_MAX_BYTES) return refuse(`${file.name} is larger than 512 KB. Use a file in the repository instead, or shorten it.`);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
    catch { return refuse(`${file.name} is not UTF-8 text.`); }
    if (!text.trim()) return refuse(`${file.name} is empty.`);
    const version = openApiVersion(text);
    if (!version) return refuse(`${file.name} is not an OpenAPI document. It must declare openapi: or swagger: at the top level.`);
    setUploadError('');
    focusAfter.current = 'replace';
    onUpload({ name: file.name, text, bytes: byteLength(text), version });
    onChange();
  }

  function drop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    setDragging(false);
    void load(event.dataTransfer.files[0]);
  }

  const pastedBytes = byteLength(pasted);
  const pastedVersion = pasted.trim() ? openApiVersion(pasted) : null;
  const meter = !pasted.trim() ? { tone: '', text: 'Paste the YAML or JSON of the OpenAPI document.' }
    : pastedBytes > API_SPEC_MAX_BYTES ? { tone: 'bad', text: 'Larger than 512 KB. Shorten it or use a file in the repository.' }
    : pastedVersion ? { tone: 'ok', text: `${pastedVersion} recognised.` }
    : { tone: 'warn', text: 'Not recognised as OpenAPI yet: it must declare openapi: or swagger: at the top level.' };

  return (
    <fieldset className="spec-field" aria-describedby={describe('dev-api-spec-about')}>
      <legend>API description</legend>
      <p id="dev-api-spec-about" className="small muted">Optional. The application's OpenAPI document: the API Contract agent reads its operations. Without it, API operations are not indexed.</p>

      <div className="segmented">
        {SOURCES.map(option => (
          <label key={option.value} className={source === option.value ? 'segment on' : 'segment'}>
            <input type="radio" name="dev-api-spec-source" value={option.value} checked={source === option.value}
              onChange={() => { setSource(option.value); onChange(); }} />
            <Icon>{option.icon}</Icon>{option.label}
          </label>
        ))}
      </div>

      <div className="spec-panel" hidden={source !== 'UPLOAD'}>
        <label htmlFor="dev-api-spec-file" className="sr-only">API description file to upload</label>
        <input ref={fileInput} id="dev-api-spec-file" name="dev-api-spec-file" type="file" accept={FILE_TYPES} className="sr-only" tabIndex={-1}
          onChange={event => { const input = event.currentTarget; void load(input.files?.[0]).finally(() => { input.value = ''; }); }} />
        {upload ? (
          <div className="spec-file" onDragOver={event => event.preventDefault()} onDrop={drop}>
            <span className="spec-file-icon"><Icon>{DOCUMENT_ICON}</Icon></span>
            <div id="dev-api-spec-file-summary" className="spec-file-text">
              <strong className="spec-file-name">{upload.name}</strong>
              <span className="spec-file-meta">{upload.version} · {formatSize(upload.bytes)}</span>
            </div>
            <div className="spec-file-actions">
              <button ref={replace} type="button" className="button compact" onClick={() => fileInput.current?.click()} aria-describedby={describe('dev-api-spec-file-summary')}>Replace</button>
              <button type="button" className="button compact" onClick={() => { focusAfter.current = 'dropzone'; onUpload(null); setUploadError(''); onChange(); }} aria-label={`Remove ${upload.name}`}>Remove</button>
            </div>
          </div>
        ) : (
          <button ref={dropzone} type="button" className={dragging ? 'dropzone dragging' : 'dropzone'} onClick={() => fileInput.current?.click()}
            onDragEnter={event => { event.preventDefault(); setDragging(true); }} onDragOver={event => event.preventDefault()}
            onDragLeave={() => setDragging(false)} onDrop={drop} aria-describedby={describe('dev-api-spec-limits')}>
            <span className="dropzone-icon"><Icon>{UPLOAD_ICON}</Icon></span>
            <span className="dropzone-text"><strong>Choose an OpenAPI file</strong> or drop it here
              <span id="dev-api-spec-limits" className="small muted">.yaml, .yml or .json, up to 512 KB</span></span>
          </button>
        )}
        {uploadError ? <p className="field-error" role="alert">{uploadError}</p> : null}
      </div>

      <div className="spec-panel" hidden={source !== 'TEXT'}>
        <label htmlFor="dev-api-spec-text">OpenAPI document</label>
        <textarea id="dev-api-spec-text" name="dev-api-spec-text" className="spec-text" value={pasted} onChange={event => setPasted(event.target.value)}
          spellCheck={false} autoComplete="off" wrap="off" rows={12} aria-describedby={describe('dev-api-spec-meter')} aria-invalid={failed || undefined}
          placeholder={'openapi: 3.0.3\ninfo:\n  title: VendorPay API\n  version: 1.0.0\npaths:\n  /payments:\n    post:\n      summary: Create a payment'} />
        <div id="dev-api-spec-meter" className="spec-meter">
          <span className={meter.tone ? `spec-status ${meter.tone}` : 'spec-status'}>{meter.text}</span>
          <span className={pastedBytes > API_SPEC_MAX_BYTES ? 'spec-size bad' : 'spec-size'}>{formatSize(pastedBytes)} of 512 KB</span>
        </div>
      </div>
      <p className="small muted spec-note">Qivvera saves a copy with the application. It does not follow later changes in the repository.</p>
    </fieldset>
  );
}
