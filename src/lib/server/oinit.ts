import { generateKeyPair } from 'node:crypto';
import { promisify } from 'node:util';
import sshpk from 'sshpk';
import logger from './logger';

// NOTE: /oinit.js is the plain-Node copy of this module (used by ws-bridge.js);
// keep the two in sync.

const generateKeyPairAsync = promisify(generateKeyPair);

const MIN_RSA_BITS = 3072;
const MAX_RSA_BITS = 16384;

/**
 * Key algorithm used when the oinit CA does not advertise `key_algorithms`
 * (oinit-ca before user-key-algorithms existed). Such CAs accept RSA keys of at
 * least 3072 bits.
 */
export const FALLBACK_KEY_ALGORITHM = 'rsa-4096';

export type KeyAlgorithm =
	| { kind: 'ed25519' }
	| { kind: 'ecdsa'; curve: string }
	| { kind: 'rsa'; bits: number };

/**
 * Parse an oinit key algorithm name (ed25519, ecdsa-256|384|521,
 * rsa-<3072..16384>), as advertised by oinit-ca.
 */
export function parseKeyAlgorithm(name: string): KeyAlgorithm | null {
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
 * FALLBACK_KEY_ALGORITHM. Returns null if none is usable.
 */
export function chooseKeyAlgorithm(advertised: unknown): string | null {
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
 */
export async function generateSshKeyPair(
	algorithm: string = FALLBACK_KEY_ALGORITHM
): Promise<{ privateKey: string; publicKey: string }> {
	const alg = parseKeyAlgorithm(algorithm);
	if (!alg) throw new Error(`Unsupported key algorithm: ${algorithm}`);

	let key: sshpk.PrivateKey;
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

	logger.debug(`[oinit.ts] Generated ephemeral ${algorithm} key pair`);
	return {
		privateKey: key.toString('openssh'),
		publicKey: key.toPublic().toString('ssh')
	};
}

/** Remove duplicate slashes (except after the protocol). */
function normalizeUrl(url: string): string {
	return url.replace(/([^:]\/)\/+/g, '$1');
}

/**
 * Fetch the key algorithms the oinit CA accepts for a host. Returns undefined
 * if the CA does not say (older CA) or cannot be reached.
 */
export async function fetchOinitKeyAlgorithms(
	endpoint: string,
	host: string
): Promise<string[] | undefined> {
	const url = normalizeUrl(`${endpoint}/${encodeURIComponent(host)}`);
	try {
		const response = await fetch(url);
		if (!response.ok) {
			logger.warn(
				`[oinit.ts] GET ${url} failed: status=${response.status} body=${await response.text()}`
			);
			return undefined;
		}
		const data = await response.json();
		return Array.isArray(data.key_algorithms) ? data.key_algorithms : undefined;
	} catch (e) {
		logger.warn(`[oinit.ts] GET ${url} failed: ${e instanceof Error ? e.message : String(e)}`);
		return undefined;
	}
}

/**
 * Fetch SSH certificate from oinit CA
 */
export async function fetchOinitCertificate(
	accessToken: string,
	publicKey: string,
	endpoint: string
): Promise<string | null> {
	const normalizedEndpoint = normalizeUrl(endpoint);

	const requestBody = {
		Publickey: publicKey,
		Token: accessToken
	};

	logger.debug(`[oinit.ts] Calling oinit CA endpoint: ${normalizedEndpoint}`);

	const response = await fetch(normalizedEndpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json'
		},
		body: JSON.stringify(requestBody)
	});

	if (!response.ok) {
		const errorText = await response.text();
		logger.error(`[oinit.ts] CA request failed: status=${response.status} body=${errorText}`);
		return null;
	}

	const data = await response.json();
	logger.debug(`[oinit.ts] CA response received`);
	return data.certificate;
}

/**
 * Obtain an ephemeral key pair and a matching certificate from the oinit CA:
 * ask the CA which key algorithms it accepts, generate a key of the first
 * supported one and have it certified.
 */
export async function obtainOinitCredentials(
	accessToken: string,
	endpoint: string,
	host: string
): Promise<{ privateKey: string; certificate: string } | null> {
	const advertised = await fetchOinitKeyAlgorithms(endpoint, host);
	const algorithm = chooseKeyAlgorithm(advertised);
	if (!algorithm) {
		logger.error(
			`[oinit.ts] None of the key algorithms accepted by the CA is supported: ${advertised?.join(', ')}`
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
