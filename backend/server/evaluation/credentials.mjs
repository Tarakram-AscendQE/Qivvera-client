/**
 * Encryption of integration secrets at rest (PATs, Jira API token, Xray client secret, OpenRouter key):
 * AES-256-GCM with the same 32-byte key as PR assurance (QIVVERA_CREDENTIAL_KEY), but its own authenticated data,
 * `qivvera-integration:v1:<applicationId>:<kind>`. A ciphertext copied onto another application or another
 * integration kind therefore does not decrypt. The existing GitHub-token sealer (pr-assurance/credentials.mjs)
 * and its authenticated data are untouched, so tokens it saved keep decrypting.
 *
 * The stored key id is the same one-way fingerprint PR assurance uses: when the deployer replaces the key,
 * secrets saved with the old one are reported as needing to be entered again, not as corrupt.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { InputError } from '../workflow-input.mjs';
import { CREDENTIAL_KEY_ENV } from '../pr-assurance/credentials.mjs';

const FORMAT = 'v1';
const aad = (applicationId, kind) => Buffer.from(`qivvera-integration:${FORMAT}:${applicationId}:${kind}`, 'utf8');
const AGAIN = 'Enter it again in the application\'s integration settings.';

/** The sealer for the key in the environment, or null when none is set. A malformed key throws at start. */
export function loadIntegrationSealer(env = process.env) {
    const raw = typeof env[CREDENTIAL_KEY_ENV] === 'string' ? env[CREDENTIAL_KEY_ENV].trim() : '';
    if (!raw) return null;
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32 || key.toString('base64') !== raw) throw new Error('INVALID_CREDENTIAL_KEY');
    const keyId = `k:${createHash('sha256').update('qivvera-credential-key-id\0').update(key).digest('hex').slice(0, 16)}`;
    return Object.freeze({
        keyId,
        /** { ciphertext, keyId } for one secret of one integration of one application. */
        seal(secret, applicationId, kind) {
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', key, nonce);
            cipher.setAAD(aad(applicationId, kind));
            const body = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
            return { ciphertext: [FORMAT, nonce, cipher.getAuthTag(), body].map(p => (typeof p === 'string' ? p : p.toString('base64'))).join('.'), keyId };
        },
        /** The secret, or an InputError that says to enter it again; never the reason in detail. */
        open({ ciphertext, keyId: storedKeyId }, applicationId, kind) {
            if (storedKeyId !== keyId) throw new InputError('INTEGRATION_KEY_CHANGED', `This integration's secret was saved with an encryption key this server no longer has. ${AGAIN}`, 409);
            const [format, nonce, tag, body] = String(ciphertext).split('.');
            try {
                if (format !== FORMAT) throw new Error('format');
                const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64'));
                decipher.setAAD(aad(applicationId, kind));
                decipher.setAuthTag(Buffer.from(tag, 'base64'));
                return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
            } catch {
                throw new InputError('INTEGRATION_SECRET_UNREADABLE', `This integration's stored secret could not be decrypted. ${AGAIN}`, 409);
            }
        },
    });
}

/** Raised when a secret must be encrypted or decrypted but the deployer has not set a key. */
export const integrationKeyMissing = () => new InputError('CREDENTIAL_KEY_NOT_CONFIGURED', `Integration secrets cannot be stored or used: ask the deployer to set ${CREDENTIAL_KEY_ENV}.`, 503);
