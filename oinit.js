import { generateKeyPair } from 'node:crypto';
import { promisify } from 'node:util';
import sshpk from 'sshpk';
import logger from './logger.js';

// NOTE: src/lib/server/oinit.ts is the SvelteKit copy of this module; keep the
// two in sync.

const generateKeyPairAsync = promisify(generateKeyPair);

const MIN_RSA_BITS = 3072;
const MAX_RSA_BITS = 16384;

/**
 * Key algorithm used when the oinit CA does not advertise `key_algorithms`
 * (oinit-ca before user-key-algorithms existed). Such CAs accept RSA keys of at
 * least 3072 bits.
 */
export const FALLBACK_KEY_ALGORITHM = 'rsa-4096';

/**
 * Parse an oinit key algorithm name (ed25519, ecdsa-256|384|521,
 * rsa-<3072..16384>), as advertised by oinit-ca.
 * @param {string} name
 * @returns {{ kind: 'ed25519' } | { kind: 'ecdsa', curve: string } | { kind: 'rsa', bits: number } | null}
 */
export function parseKeyAlgorithm(name) {
	const n = String(name).trim().toLowerCase();
	if (n === 'ed25519') return { kind: 'ed25519' };
	const ecdsa = /^ecdsa-(256|384|521)$/.exec(n);
	if (ecdsa) return { kind: 'ecdsa', curve: `nistp${ecdsa[1]}` };
	const rsa = /^rsa-([1-9][0-9]*)$/.exec(n);
	if (rsa) {
		const bits = Number(rsa[1]);
		if (bits >= MIN_RSA_BITS && bits <= MAX_RSA_BITS) return { kind: 'rsa', bits };
	}
	return null;
}

/**
 * Pick the first algorithm from the CA's list (in the CA's order of
 * preference) that this client supports. Without a list, use
 * FALLBACK_KEY_ALGORITHM.
 * @param {unknown} advertised - `key_algorithms` from GET /{host}
 * @returns {string | null} the chosen algorithm name, or null if none is usable
 */
export function chooseKeyAlgorithm(advertised) {
	if (!Array.isArray(advertised) || advertised.length === 0) return FALLBACK_KEY_ALGORITHM;
	for (const name of advertised) {
		if (typeof name === 'string' && parseKeyAlgorithm(name)) return name.trim().toLowerCase();
	}
	return null;
}

/**
 * Generate an ephemeral SSH key pair for oinit certificate authentication.
 * RSA generation runs on the libuv thread pool so it does not block the event
 * loop (and thereby all other sessions) for the seconds it can take.
 * @param {string} [algorithm] - oinit key algorithm name, default FALLBACK_KEY_ALGORITHM
 * @returns {Promise<{ privateKey: string, publicKey: string }>}
 */
export async function generateSshKeyPair(algorithm = FALLBACK_KEY_ALGORITHM) {
	const alg = parseKeyAlgorithm(algorithm);
	if (!alg) throw new Error(`Unsupported key algorithm: ${algorithm}`);

	let key;
	if (alg.kind === 'rsa') {
		const { privateKey } = await generateKeyPairAsync('rsa', {
			modulusLength: alg.bits,
			privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
			publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
		});
		key = sshpk.parsePrivateKey(privateKey, 'pem');
	} else if (alg.kind === 'ecdsa') {
		key = sshpk.generatePrivateKey('ecdsa', { curve: alg.curve });
	} else {
		key = sshpk.generatePrivateKey('ed25519');
	}

	logger.debug(`[oinit.js] Generated ephemeral ${algorithm} key pair`);
	return {
		privateKey: key.toString('openssh'),
		publicKey: key.toPublic().toString('ssh')
	};
}

/** Remove duplicate slashes (except after the protocol). */
function normalizeUrl(url) {
	return url.replace(/([^:]\/)\/+/g, '$1');
}

/**
 * Fetch the key algorithms the oinit CA accepts for a host.
 * @param {string} endpoint - oinit CA API base URL (…/oinit/api/v1)
 * @param {string} host - SSH host name
 * @returns {Promise<string[] | undefined>} undefined if the CA does not say
 */
export async function fetchOinitKeyAlgorithms(endpoint, host) {
	const url = normalizeUrl(`${endpoint}/${encodeURIComponent(host)}`);
	try {
		const response = await fetch(url);
		if (!response.ok) {
			logger.warn(
				`[oinit.js] GET ${url} failed: status=${response.status} body=${await response.text()}`
			);
			return undefined;
		}
		const data = await response.json();
		return Array.isArray(data.key_algorithms) ? data.key_algorithms : undefined;
	} catch (e) {
		logger.warn(`[oinit.js] GET ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
		return undefined;
	}
}

/**
 * Fetch SSH certificate from oinit CA
 * @param {string} accessToken - OIDC access token
 * @param {string} publicKey - SSH public key in OpenSSH format
 * @param {string} endpoint - oinit CA certificate endpoint URL
 * @returns {Promise<string | null>} The SSH certificate or null on failure
 */
export async function fetchOinitCertificate(accessToken, publicKey, endpoint) {
	const normalizedEndpoint = normalizeUrl(endpoint);

	const requestBody = {
		Publickey: publicKey,
		Token: accessToken
	};

	logger.debug(`[oinit.js] Calling oinit CA endpoint: ${normalizedEndpoint}`);

	const response = await fetch(normalizedEndpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(requestBody)
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error(`[oinit.js] CA request failed: status=${response.status} body=${errorText}`);
		return null;
	}

	const data = await response.json();
	logger.debug(`[oinit.js] CA response received`);
	return data.certificate;
}

/**
 * Obtain an ephemeral key pair and a matching certificate from the oinit CA:
 * ask the CA which key algorithms it accepts, generate a key of the first
 * supported one and have it certified.
 * @param {string} accessToken - OIDC access token
 * @param {string} endpoint - oinit CA API base URL (…/oinit/api/v1)
 * @param {string} host - SSH host name
 * @returns {Promise<{ privateKey: string, certificate: string } | null>}
 */
export async function obtainOinitCredentials(accessToken, endpoint, host) {
	const advertised = await fetchOinitKeyAlgorithms(endpoint, host);
	const algorithm = chooseKeyAlgorithm(advertised);
	if (!algorithm) {
		logger.error(
			`[oinit.js] None of the key algorithms accepted by the CA is supported: ${advertised?.join(', ')}`
		);
		return null;
	}

	const keyPair = await generateSshKeyPair(algorithm);
	const certificate = await fetchOinitCertificate(
		accessToken,
		keyPair.publicKey,
		`${endpoint}/${encodeURIComponent(host)}/certificate`
	);
	if (!certificate) return null;
	return { privateKey: keyPair.privateKey, certificate };
}
