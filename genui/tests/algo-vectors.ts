// Shared known answers for tests/algo-*.test.ts (Bun) and tests/browser-algo.ts (Chrome).

/** SHA-256 of the identicon SVG produced by the upstream package (@nimiq/identicons 1.6.2,
 * its NodeJS build: dist/identicons.bundle.cjs.js + dom-parser), with the random clip-path
 * id replaced by "hexagon-clip-X". */
export const IDENTICON_VECTORS: [string, string][] = [
	["1", 'f613a8fc065064de008058344c1b288a0da7ce10a2566c6df2163bbeb89a08f4'],
	["NQ07 0000 0000 0000 0000 0000 0000 0000 0000", '3f0c83aae3563e9d0d2c84fb092ffd31cdfb6897fc63dfae1212527fbd7810c9'],
	["NQ48 8CKH BA24 2VR3 N249 N8MN J5XX 74DB 5XJ8", 'c7ff778dec8889a775e2bc4707e8efbfe19eba9188e2c31c4d040699bbf507fd'],
	["NQ09 VF5Y 1PKV MRM4 5LE1 55KV P6R2 GXYJ XYQF", '0a0b67f18fa3f26512999615731a867a7b31eaf5e517f7c1d4200567b3a73a71'],
	["0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", 'c9e473db1d3f714070debd1a0e2c057233017eedfa79cf18bf641eaabf8aed52'],
	["0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", '36e25c277361450397331575d42ddf275c81719edf8f5ac3062c2de6bf2312f1'],
	["0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359", '564c4b72a49cbd6e3540143497059efe49c57ceb8890ca7d07bb20c7d612a450'],
	["0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB", 'e35a364899ab88757c053d080429b2986ff1101f854b2b36b568f0db4df38ae8'],
	["0x0000000000000000000000000000000000000000", '82023b3cb08462b07250e42d27372071ac3fc47db1debe226366330c325ab22d'],
	["vitalik.eth", '8b1cc4d9e3ee1e89c112f077deb3921e2adb2feb506dddd200751e26727f7c96'],
	["alice", '1f916dceba9f739b54119494597521d593704a3c0702d827c7097bacc11a2fed'],
	["Bob", 'ccdaabbcfb53d8af0905cf595844f53c898d1637adeed14f4e68df38568bbbe4'],
	["nimiq", 'e0e3b992beb94f3b5a7c1ea3c95b415bbfee496edd3e270decf8e473207600ff'],
	["a", 'b7b0b4dd2266870c96a6c30d8fe653f55a9cfa184ee6f39a72ec08b71584ef9f'],
	["Hello, world!", '954d1e7f162bbab6468ab126dc6dae879d88ac51fd58433f37ee566d9eba7c22'],
	["中文名字", '24b6142a7452f74d9394b41539daacd885815f1c2b9fb40be81cacb13c8c18e0'],
	["шифр", '46368c304b82b1f2d3c95792e045c80fd511b006eb62175edecc14f10f6385be'],
	["🦊 fox", 'cd157eb091fd110ae5e2a2193a60bf8458232665366eab1dcb321457e638bc3d'],
	["𝔘𝔫𝔦𝔠𝔬𝔡𝔢", '9869e1d6c8ae4c336dba82e7d19b37104ffc6acd004de0708319e3e9193d3a0f'],
	["  spaced  ", 'acfc3f677e0e020ee670d42d646d6935aa8e688cf28b93000ac8d990c7beee15'],
	["tab\there", '3c081cc4119dac4c678a2ef9a8df96338f3a19d09993f8807dabe0ce99283fb1'],
	["NQ00", '4a48fb660f433cb43f7fc850edabb9bb9cf5f25c0691899275d441dc855c4e2c'],
	["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", '42cd55b3c0cbfd8ff31f5579a856f4a88d31a2de4b25d44c7fbba95ed29a9fc9'],
	["", 'feff6a0856d593995f4d9a81fcdb0a8dc9d1ab3b495741b73b9de17dbc37d849'],
];

/** Normalises an identicon SVG for comparison: the clip-path id (upstream: random; ours:
 * from the input), and the redundant xmlns that a browser's XML serializer (innerHTML in
 * an XML document, which upstream uses to copy the sprite parts) writes on every child
 * element; dom-parser (upstream's Node path) returns the source text without it. */
export const normaliseIdenticon = (svg: string) =>
	svg.replace(/hexagon-clip-\d+/g, 'hexagon-clip-X').replace(/(<(?!svg[\s>])[a-zA-Z]+[^<>]*?) xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '$1');

/** SHA-256 of the ML-DSA-44 public key for the all-zero 32-byte seed, as derived by
 * BoringSSL (Bun's node:crypto, from a PKCS#8 seed key). */
export const ML_DSA_44_ZERO_SEED_PK_SHA256 = 'eb4e7302842153b0fa19e8620739ad258af4929c26dd89079a7ec7d4282208e1';
