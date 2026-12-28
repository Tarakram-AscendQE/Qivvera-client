/**
 * The backend's only way to the agents service (spec §1): one fixed, operator-configured address and a service
 * token. Fails closed: a half-configured pair stops the server starting, and without it no index or run is asked
 * for. Requests use redirect 'manual' (a redirect is refused), a timeout, and never put a secret in an error.
 *
 *   QIVVERA_AGENTS_URL            http(s)://host[:port], no path, query or credentials (e.g. http://agents:8700)
 *   QIVVERA_AGENTS_SERVICE_TOKEN  at least 32 characters; the same value the agents service starts with
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { InputError } from "../workflow-input.mjs";

const MIN_TOKEN = 32;
/** A search waits less than the 10 s a run or index request may: someone is typing. */
const EMBED_TIMEOUT_MS = 5_000;
const EMBEDDING_SIZE = 1536;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;

/** { url, token } from the environment, null when neither is set; throws when only one is, or either is malformed. */
export function loadAgentsConfig(env = process.env) {
  const rawUrl =
    typeof env.QIVVERA_AGENTS_URL === "string"
      ? env.QIVVERA_AGENTS_URL.trim()
      : "";
  const token =
    typeof env.QIVVERA_AGENTS_SERVICE_TOKEN === "string"
      ? env.QIVVERA_AGENTS_SERVICE_TOKEN.trim()
      : "";
  if (!rawUrl && !token) return null;
  if (!rawUrl || !token) throw new Error("AGENTS_CONFIG_INCOMPLETE");
  if (token.length < MIN_TOKEN)
    throw new Error("AGENTS_SERVICE_TOKEN_TOO_SHORT");
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("AGENTS_URL_INVALID");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  )
    throw new Error("AGENTS_URL_INVALID");
  return Object.freeze({ url: url.origin, token });
}

/** The client for one configuration. `post` answers { status, json } or throws an InputError in words. */
export function agentsClient(
  config,
  { fetchFn = fetch, timeoutMs = 10_000 } = {},
) {
  /** Constant-time check of a bearer token the agents service sent back (the internal publish route). */
  const expected = createHash("sha256").update(config.token).digest();
  const verify = (header) => {
    const supplied =
      typeof header === "string" && header.startsWith("Bearer ")
        ? header.slice(7)
        : "";
    return (
      supplied.length > 0 &&
      timingSafeEqual(createHash("sha256").update(supplied).digest(), expected)
    );
  };
  async function post(path, body, limitMs = timeoutMs) {
    let response;
    try {
      response = await fetchFn(config.url + path, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(limitMs),
        headers: {
          Authorization: `Bearer ${config.token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        "The agents service could not be reached. Try again shortly.",
        503,
      );
    }
    const text = await response.text().catch(() => "");
    if (response.status >= 300 && response.status < 400)
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        "The agents service answered with a redirect, which is refused.",
        503,
      );
    if (response.status === 401)
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        "The agents service refused this server's token. Ask the deployer to check QIVVERA_AGENTS_SERVICE_TOKEN.",
        503,
      );
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }
  return Object.freeze({
    verify,
    /** Asks for an evaluation's run. 202 { accepted } (false when the deployment has external AI switched off). */
    async requestRun(evaluationId, body) {
      const { status, json } = await post(
        `/v1/evaluations/${encodeURIComponent(evaluationId)}/run`,
        body,
      );
      if (status === 202)
        return {
          accepted: json?.accepted === true,
          reason:
            typeof json?.reason === "string" ? json.reason.slice(0, 60) : null,
        };
      if (status === 409)
        throw new InputError(
          "RUN_ALREADY_ACTIVE",
          "This evaluation is already running.",
          409,
        );
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        `The agents service could not start the evaluation (${typeof json?.error === "string" ? json.error.slice(0, 60) : status}).`,
        503,
      );
    },
    /**
     * Asks for a policy-mapping round of a frozen set (spec/verification-workflow/SPEC-policy-mapping.md). 202 when accepted;
     * anything else is refused, in words. Asked once: the caller never repeats it.
     */
    async requestPolicyMapping(roundId, body) {
      const { status, json } = await post(
        `/v1/policy-mapping-rounds/${encodeURIComponent(roundId)}/run`,
        body,
      );
      if (status === 202) return { accepted: true };
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        `The agents service did not start the verification round (${typeof json?.error === "string" ? json.error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 60) : status}).`,
        503,
      );
    },
    /** Asks for a test coverage check of a frozen set (spec/verification-workflow/SPEC-test-coverage.md). Asked once. */
    async requestCoverage(checkId, body) {
      const { status, json } = await post(
        `/v1/coverage-checks/${encodeURIComponent(checkId)}/run`,
        body,
      );
      if (status === 202) return { accepted: true };
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        `The agents service did not start the coverage check (${typeof json?.error === "string" ? json.error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 60) : status}).`,
        503,
      );
    },
    /** Asks to compare one failed test with its obligation (spec/verification-workflow/SPEC-disposition.md). Asked once. */
    async requestConflictCheck(checkId, body) {
      const { status, json } = await post(
        `/v1/conflict-checks/${encodeURIComponent(checkId)}/run`,
        body,
      );
      if (status === 202) return { accepted: true };
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        `The agents service did not start the comparison (${typeof json?.error === "string" ? json.error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 60) : status}).`,
        503,
      );
    },
    /** Asks the Execution Agent for an application's start steps (spec/verification-workflow/SPEC-execution-worker.md). Asked once. */
    async requestStartStepsProposal(proposalId, body) {
      const { status, json } = await post(
        `/v1/start-steps-proposals/${encodeURIComponent(proposalId)}/run`,
        body,
      );
      if (status === 202) return { accepted: true };
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        `The agents service did not start the proposal (${typeof json?.error === "string" ? json.error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 60) : status}).`,
        503,
      );
    },
    /** Asks for an indexing pass. 202 when accepted; 409 when one is already running for that application. */
    async requestIndex(applicationId, body) {
      const { status, json } = await post(
        `/v1/applications/${encodeURIComponent(applicationId)}/index`,
        body,
      );
      if (status === 202) return { accepted: true };
      if (status === 409)
        throw new InputError(
          "INDEX_ALREADY_RUNNING",
          "An index pass is already running for this application.",
          409,
        );
      throw new InputError(
        "AGENTS_UNAVAILABLE",
        `The agents service could not start the index (${typeof json?.error === "string" ? json.error.slice(0, 60) : status}).`,
        503,
      );
    },
    /**
     * The embedding of one search text (change-capture search over the RAG index): { model, embedding }, or null when
     * the agents service cannot give one (embeddings off, not reachable, slow, or an answer that is not exactly a model
     * name and 1536 finite numbers). Never throws: the search then goes on with word matches. Only the typed text is
     * sent (no tenant, application or person), and it is never logged here.
     */
    async embedQuery(text) {
      try {
        const { status, json } = await post("/v1/embed-query", { text }, EMBED_TIMEOUT_MS);
        const vector = json?.embedding;
        if (
          status !== 200 ||
          typeof json?.model !== "string" ||
          !MODEL_NAME.test(json.model) ||
          !Array.isArray(vector) ||
          vector.length !== EMBEDDING_SIZE ||
          vector.some((v) => typeof v !== "number" || !Number.isFinite(v))
        )
          return null;
        return { model: json.model, embedding: vector };
      } catch {
        return null;
      }
    },
  });
}
