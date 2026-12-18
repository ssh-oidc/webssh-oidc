import { afterEach, describe, expect, it, vi } from 'vitest';
import sshpk from 'sshpk';
// @ts-expect-error ssh2 ships no type declarations in this fork
import { utils as ssh2Utils } from 'ssh2';
import {
	chooseKeyAlgorithm,
	FALLBACK_KEY_ALGORITHM,
	generateSshKeyPair,
	obtainOinitCredentials,
	parseKeyAlgorithm
} from './oinit';

describe('parseKeyAlgorithm', () => {
	it('accepts the oinit-ca algorithm names', () => {
		expect(parseKeyAlgorithm('ed25519')).toEqual({ kind: 'ed25519' });
		expect(parseKeyAlgorithm('ECDSA-384')).toEqual({ kind: 'ecdsa', curve: 'nistp384' });
		expect(parseKeyAlgorithm('rsa-4096')).toEqual({ kind: 'rsa', bits: 4096 });
	});

	it.each(['', 'dsa', 'rsa', 'rsa-2048', 'rsa-99999', 'rsa-04096', 'ecdsa-512', 'mlkem-768'])(
		'rejects %j',
		(name) => {
			expect(parseKeyAlgorithm(name)).toBeNull();
		}
	);
});

describe('chooseKeyAlgorithm', () => {
	it('falls back to rsa-4096 for CAs that advertise nothing', () => {
		expect(FALLBACK_KEY_ALGORITHM).toBe('rsa-4096');
		expect(chooseKeyAlgorithm(undefined)).toBe('rsa-4096');
		expect(chooseKeyAlgorithm([])).toBe('rsa-4096');
	});

	it('follows the CA order and skips unknown names', () => {
		expect(chooseKeyAlgorithm(['ed25519', 'rsa-4096'])).toBe('ed25519');
		expect(chooseKeyAlgorithm(['mlkem-768', 'ecdsa-256'])).toBe('ecdsa-256');
		expect(chooseKeyAlgorithm(['mlkem-768'])).toBeNull();
	});
});

describe('generateSshKeyPair', () => {
	it.each([
		['ed25519', 'ed25519', undefined],
		['ecdsa-256', 'ecdsa', 256],
		['ecdsa-521', 'ecdsa', 521],
		['rsa-3072', 'rsa', 3072]
	])('generates %s keys usable by ssh2', async (name, type, size) => {
		const { privateKey, publicKey } = await generateSshKeyPair(name);

		const pub = sshpk.parseKey(publicKey, 'ssh');
		expect(pub.type).toBe(type);
		if (size) expect(pub.size).toBe(size);

		// The private key must be accepted by ssh2 (which does the SSH auth)
		// and match the public key that gets certified.
		const parsed = ssh2Utils.parseKey(privateKey);
		expect(parsed).not.toBeInstanceOf(Error);
		const parsedKey = Array.isArray(parsed) ? parsed[0] : parsed;
		expect(parsedKey.getPublicSSH().equals(pub.toBuffer('rfc4253'))).toBe(true);
	});

	it('rejects unsupported algorithms', async () => {
		await expect(generateSshKeyPair('rsa-1024')).rejects.toThrow();
	});
});

describe('obtainOinitCredentials', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	function stubCa(hostInfo: object) {
		const posted: { url: string; body: { Publickey: string } }[] = [];
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
				if (init?.method === 'POST') {
					posted.push({ url, body: JSON.parse(init.body ?? '{}') });
					return new Response(JSON.stringify({ certificate: 'CERT' }), { status: 201 });
				}
				return new Response(JSON.stringify(hostInfo), { status: 200 });
			})
		);
		return posted;
	}

	it('uses the first advertised algorithm', async () => {
		const posted = stubCa({ key_algorithms: ['ecdsa-384', 'rsa-4096'] });
		const creds = await obtainOinitCredentials('tok', 'http://ca/oinit/api/v1/', 'h.example');
		expect(creds?.certificate).toBe('CERT');
		expect(posted[0].url).toBe('http://ca/oinit/api/v1/h.example/certificate');
		expect(posted[0].body.Publickey).toMatch(/^ecdsa-sha2-nistp384 /);
	});

	it('falls back to rsa-4096 against an older CA', async () => {
		const posted = stubCa({ publickey: 'x', providers: [] });
		await obtainOinitCredentials('tok', 'http://ca/oinit/api/v1', 'h.example');
		const pub = sshpk.parseKey(posted[0].body.Publickey, 'ssh');
		expect(pub.type).toBe('rsa');
		expect(pub.size).toBe(4096);
	});

	it('fails without contacting the CA for a certificate if nothing is usable', async () => {
		const posted = stubCa({ key_algorithms: ['mlkem-768'] });
		expect(await obtainOinitCredentials('tok', 'http://ca/oinit/api/v1', 'h')).toBeNull();
		expect(posted).toHaveLength(0);
	});
});
