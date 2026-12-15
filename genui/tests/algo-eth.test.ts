// The `eth` sandbox library (src/algo/eth.ts, bundled as vendor/eth.js): published vectors.
import { describe, expect, test } from 'bun:test';
import { eth } from '../src/algo/eth.ts';

const word = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0');

describe('hashing', () => {
	test('keccak256 known answers', () => {
		expect(eth.keccak256('0x')).toBe('0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
		expect(eth.keccak256(eth.stringToHex('abc'))).toBe('0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
	});
	test('sha256 known answers (FIPS 180-2 "abc")', () => {
		expect(eth.sha256(eth.stringToHex('abc'))).toBe('0xba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
	});
});

describe('addresses (EIP-55)', () => {
	// The test cases listed in EIP-55.
	const vectors = [
		'0x52908400098527886E0F7030069857D2E4169EE7',
		'0x8617E340B3D01FA5F11F306F4090FD50E238070D',
		'0xde709f2102306220921060314715629080e2fb77',
		'0x27b1fdb04752bbc536007a920d24acb045561c26',
		'0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
		'0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
		'0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
		'0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
	];
	test('getAddress produces the checksummed form from any case', () => {
		for (const v of vectors) {
			expect(eth.getAddress(v.toLowerCase() as `0x${string}`)).toBe(v as `0x${string}`);
			expect(eth.isAddress(v)).toBe(true);
		}
	});
	test('a wrong checksum is not an address (strict) but is accepted loosely', () => {
		const bad = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD';
		expect(eth.isAddress(bad)).toBe(false);
		expect(eth.isAddress(bad, { strict: false })).toBe(true);
		// getAddress re-checksums whatever case it is given; it throws only on non-addresses.
		expect(eth.getAddress(bad)).toBe('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed');
		expect(eth.isAddress('0x123')).toBe(false);
		expect(() => eth.getAddress('0x123')).toThrow();
	});
	test('CREATE address (nonce 0 of a known deployer)', () => {
		// keccak256(rlp([sender, nonce]))[12:]: recomputed independently from the RLP.
		const from = '0x6ac7ea33f8831ea9dcc53393aaa88b25a785dbf0';
		const expected = eth.getAddress(eth.slice(eth.keccak256(eth.toRlp([from, '0x'])), 12));
		expect(eth.getCreateAddress({ from, nonce: 0n })).toBe(expected);
		expect(eth.getCreateAddress({ from, nonce: 0n })).toBe('0xcd234A471b72ba2F1Ccf0A70FCABA648a5eeCD8d');
	});
});

describe('ABI (Solidity ABI specification examples)', () => {
	test('selector transfer(address,uint256) = 0xa9059cbb', () => {
		expect(eth.toFunctionSelector('transfer(address,uint256)')).toBe('0xa9059cbb');
		expect(eth.toFunctionSelector(eth.getAbiItem({ abi: eth.erc20Abi, name: 'transfer' }) as any)).toBe('0xa9059cbb');
		expect(eth.toEventSelector('Transfer(address,address,uint256)')).toBe('0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
	});

	test('baz(uint32,bool) with 69, true', () => {
		const abi = eth.parseAbi(['function baz(uint32 x, bool y) returns (bool r)']);
		const data = eth.encodeFunctionData({ abi, functionName: 'baz', args: [69, true] });
		expect(data).toBe(`0xcdcd77c0${word('45')}${word('1')}`);
		expect(eth.decodeFunctionData({ abi, data })).toEqual({ functionName: 'baz', args: [69, true] });
	});

	test('bar(bytes3[2]) with ["abc", "def"]', () => {
		const abi = eth.parseAbi(['function bar(bytes3[2] xy)']);
		const args = [[eth.stringToHex('abc'), eth.stringToHex('def')]] as const;
		expect(eth.encodeFunctionData({ abi, functionName: 'bar', args })).toBe(`0xfce353f6${'616263'.padEnd(64, '0')}${'646566'.padEnd(64, '0')}`);
	});

	test('sam(bytes,bool,uint256[]) with "dave", true, [1,2,3] (dynamic types)', () => {
		const abi = eth.parseAbi(['function sam(bytes, bool, uint256[])']);
		const data = eth.encodeFunctionData({ abi, functionName: 'sam', args: [eth.stringToHex('dave'), true, [1n, 2n, 3n]] });
		const expected = `0xa5643bf2${[word('60'), word('1'), word('a0'), word('4'), '64617665'.padEnd(64, '0'), word('3'), word('1'), word('2'), word('3')].join('')}`;
		expect(data).toBe(expected);
		const back = eth.decodeFunctionData({ abi, data });
		expect(back.args).toEqual(['0x64617665', true, [1n, 2n, 3n]]);
	});

	test('f(uint256,uint32[],bytes10,bytes) — the "use of dynamic types" example', () => {
		const abi = eth.parseAbi(['function f(uint256, uint32[], bytes10, bytes)']);
		const data = eth.encodeFunctionData({ abi, functionName: 'f', args: [0x123n, [0x456, 0x789], eth.stringToHex('1234567890'), eth.stringToHex('Hello, world!')] });
		const expected = [
			'0000000000000000000000000000000000000000000000000000000000000123',
			'0000000000000000000000000000000000000000000000000000000000000080',
			'3132333435363738393000000000000000000000000000000000000000000000',
			'00000000000000000000000000000000000000000000000000000000000000e0',
			'0000000000000000000000000000000000000000000000000000000000000002',
			'0000000000000000000000000000000000000000000000000000000000000456',
			'0000000000000000000000000000000000000000000000000000000000000789',
			'000000000000000000000000000000000000000000000000000000000000000d',
			'48656c6c6f2c20776f726c642100000000000000000000000000000000000000',
		].join('');
		expect(data).toBe(`0x8be65246${expected}`);
	});

	test('g(uint256[][],string[]) — nested dynamic arrays', () => {
		const abi = eth.parseAbi(['function g(uint256[][], string[])']);
		const data = eth.encodeFunctionData({ abi, functionName: 'g', args: [[[1n, 2n], [3n]], ['one', 'two', 'three']] });
		const expected = [
			'40', '140', '2', '40', 'a0', '2', '1', '2', '1', '3', '3', '60', 'a0', 'e0', '3',
		].map(word).join('');
		const strings = ['6f6e65'.padEnd(64, '0'), word('3'), '74776f'.padEnd(64, '0'), word('5'), '7468726565'.padEnd(64, '0')].join('');
		expect(data).toBe(`0x2289b18c${expected}${strings}`);
		expect(eth.decodeFunctionData({ abi, data }).args).toEqual([[[1n, 2n], [3n]], ['one', 'two', 'three']]);
	});

	test('nested tuples round-trip through encode/decodeAbiParameters', () => {
		const params = eth.parseAbiParameters('(uint256 id, (address owner, bytes data)[] items, string note), bool');
		const values = [
			{ id: 7n, items: [{ owner: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', data: '0xdeadbeef' }, { owner: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', data: '0x' }], note: '你好' },
			false,
		] as const;
		const encoded = eth.encodeAbiParameters(params, values as any);
		expect(eth.decodeAbiParameters(params, encoded)).toEqual(values as any);
	});

	test('events: encode topics and decode a Transfer log', () => {
		const from = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
		const to = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
		const topics = eth.encodeEventTopics({ abi: eth.erc20Abi, eventName: 'Transfer', args: { from, to } });
		expect(topics[0]).toBe('0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
		const log = eth.decodeEventLog({ abi: eth.erc20Abi, data: eth.encodeAbiParameters([{ type: 'uint256' }], [5n]), topics: topics as any });
		expect(log).toEqual({ eventName: 'Transfer', args: { from, to, value: 5n } } as any);
	});

	test('function results and malformed data', () => {
		const result = eth.encodeFunctionResult({ abi: eth.erc20Abi, functionName: 'balanceOf', result: 10n ** 18n });
		expect(eth.decodeFunctionResult({ abi: eth.erc20Abi, functionName: 'balanceOf', data: result })).toBe(10n ** 18n);
		expect(() => eth.decodeFunctionData({ abi: eth.erc20Abi, data: '0x12345678' })).toThrow();
		expect(() => eth.decodeAbiParameters([{ type: 'uint256' }], '0x1234')).toThrow();
	});

	test('formatAbiItem gives the canonical signature (JSON ABI → signature)', () => {
		const item = JSON.parse('{"type":"function","name":"transfer","inputs":[{"name":"to","type":"address"},{"name":"amount","type":"uint256"}],"outputs":[{"type":"bool"}],"stateMutability":"nonpayable"}');
		expect(eth.formatAbiItem(item)).toBe('transfer(address,uint256)');
	});
});

describe('EIP-712 (the "Mail" example of the EIP)', () => {
	const typedData = {
		domain: { name: 'Ether Mail', version: '1', chainId: 1, verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC' },
		types: {
			Person: [
				{ name: 'name', type: 'string' },
				{ name: 'wallet', type: 'address' },
			],
			Mail: [
				{ name: 'from', type: 'Person' },
				{ name: 'to', type: 'Person' },
				{ name: 'contents', type: 'string' },
			],
		},
		primaryType: 'Mail',
		message: {
			from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' },
			to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' },
			contents: 'Hello, Bob!',
		},
	} as const;

	test('domain separator, struct hash and signing hash', () => {
		expect(eth.hashDomain({ domain: typedData.domain, types: { EIP712Domain: eth.getTypesForEIP712Domain({ domain: typedData.domain }), ...typedData.types } })).toBe(
			'0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f',
		);
		expect(eth.hashStruct({ data: typedData.message, primaryType: 'Mail', types: typedData.types })).toBe('0xc52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e');
		expect(eth.hashTypedData(typedData)).toBe('0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2');
	});

	test('the published signature by keccak256("cow") recovers the Cow wallet', async () => {
		const signature = eth.serializeSignature({
			r: '0x4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9d',
			s: '0x07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b91562',
			v: 28n,
		});
		expect(await eth.recoverTypedDataAddress({ ...typedData, signature })).toBe('0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826');
		const privateKey = eth.keccak256(eth.stringToHex('cow'));
		expect(eth.privateKeyToAddress(privateKey)).toBe('0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826');
		expect(eth.parseSignature(await eth.signTypedData({ ...typedData, privateKey }))).toMatchObject({
			r: '0x4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9d',
			s: '0x07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b91562',
		});
		expect(await eth.verifyTypedData({ ...typedData, address: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826', signature })).toBe(true);
	});
});

describe('EIP-191 personal messages', () => {
	test('hashMessage equals keccak256("\\x19Ethereum Signed Message:\\n" + len + message)', () => {
		expect(eth.hashMessage('hello world')).toBe('0xd9eba16ed0ecae432b71fe008c98cc872bb4cc214d3220a36f365326cf807d68');
		const m = 'GenUI ✓';
		const bytes = eth.stringToBytes(m);
		expect(eth.hashMessage(m)).toBe(eth.keccak256(eth.concat([eth.stringToBytes(`\x19Ethereum Signed Message:\n${bytes.length}`), bytes])) as any);
		expect(eth.hashMessage({ raw: '0x68656c6c6f20776f726c64' })).toBe(eth.hashMessage('hello world'));
	});
	test('sign → recover → verify round trip; a different message fails', async () => {
		const privateKey = eth.generatePrivateKey();
		const account = eth.privateKeyToAccount(privateKey);
		const signature = await account.signMessage({ message: 'hi' });
		expect(await eth.recoverMessageAddress({ message: 'hi', signature })).toBe(account.address);
		expect(await eth.verifyMessage({ address: account.address, message: 'hi', signature })).toBe(true);
		expect(await eth.verifyMessage({ address: account.address, message: 'hi!', signature })).toBe(false);
	});
});

describe('units', () => {
	test('parse / format', () => {
		expect(eth.parseEther('1.5')).toBe(1_500_000_000_000_000_000n);
		expect(eth.formatEther(1n)).toBe('0.000000000000000001');
		expect(eth.parseUnits('12.5', 6)).toBe(12_500_000n);
		expect(eth.formatUnits(123456789n, 6)).toBe('123.456789');
		expect(eth.parseGwei('2')).toBe(2_000_000_000n);
	});
});

describe('ERC-4337 user operation hash', () => {
	// viem documents no published vector; this checks it against the v0.6 formula of the
	// ERC: keccak256(abi.encode(keccak256(abi.encode(op fields with hashed bytes)), entryPoint, chainId)).
	test('entry point 0.6 matches the ERC-4337 formula', () => {
		const op = {
			sender: '0x1306b01bC3e4AD202612D3843387e94737673F53',
			nonce: 5n,
			initCode: '0x',
			callData: '0xdeadbeef',
			callGasLimit: 100_000n,
			verificationGasLimit: 200_000n,
			preVerificationGas: 50_000n,
			maxFeePerGas: 3_000_000_000n,
			maxPriorityFeePerGas: 1_000_000_000n,
			paymasterAndData: '0x',
			signature: '0x',
		} as const;
		const inner = eth.keccak256(
			eth.encodeAbiParameters(eth.parseAbiParameters('address, uint256, bytes32, bytes32, uint256, uint256, uint256, uint256, uint256, bytes32'), [
				op.sender, op.nonce, eth.keccak256(op.initCode), eth.keccak256(op.callData), op.callGasLimit, op.verificationGasLimit, op.preVerificationGas, op.maxFeePerGas, op.maxPriorityFeePerGas, eth.keccak256(op.paymasterAndData),
			]),
		);
		const expected = eth.keccak256(eth.encodeAbiParameters(eth.parseAbiParameters('bytes32, address, uint256'), [inner, eth.entryPoint06Address, 1n]));
		expect(eth.getUserOperationHash({ userOperation: op, entryPointAddress: eth.entryPoint06Address, entryPointVersion: '0.6', chainId: 1 })).toBe(expected);
	});
});

describe('transactions and EIP-7702', () => {
	test('serialize → parse round trip, signed tx recovers its sender', async () => {
		const privateKey = eth.keccak256(eth.stringToHex('cow'));
		const tx = { chainId: 1, nonce: 0, to: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB', value: eth.parseEther('0.01'), maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n, gas: 21000n, type: 'eip1559' } as const;
		const signed = await eth.signTransaction({ transaction: tx, privateKey });
		const parsed = eth.parseTransaction(signed);
		expect(parsed).toMatchObject({ value: tx.value, chainId: 1, type: 'eip1559', gas: 21000n, nonce: 0 });
		expect(eth.isAddressEqual(parsed.to!, tx.to)).toBe(true);
		expect(await eth.recoverTransactionAddress({ serializedTransaction: signed as any })).toBe('0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826');
	});
	test('hashAuthorization = keccak256(0x05 ‖ rlp([chainId, address, nonce]))', () => {
		const a = { chainId: 1, address: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB', nonce: 7 } as const;
		expect(eth.hashAuthorization(a)).toBe(eth.keccak256(eth.concat(['0x05', eth.toRlp([eth.numberToHex(1), a.address, eth.numberToHex(7)])])));
	});
});
