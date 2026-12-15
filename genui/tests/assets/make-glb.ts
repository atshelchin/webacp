// Writes tests/assets/model.glb: a small two-part model (a lathed vase on a round base),
// positions + normals + indices, no materials (so the viewer applies palette colors).
// `bun tests/assets/make-glb.ts`
import { join } from 'node:path';

type Part = { name: string; positions: number[]; normals: number[]; indices: number[] };

/** A surface of revolution around Y from a profile of [radius, y] points. */
function lathe(name: string, profile: [number, number][], segments: number): Part {
	const positions: number[] = [];
	const normals: number[] = [];
	const indices: number[] = [];
	for (let i = 0; i <= segments; i++) {
		const a = (i / segments) * Math.PI * 2;
		const [c, s] = [Math.cos(a), Math.sin(a)];
		for (let j = 0; j < profile.length; j++) {
			const [r, y] = profile[j];
			positions.push(r * c, y, r * s);
			// Profile tangent → normal in the (r, y) plane, rotated around Y.
			const [r0, y0] = profile[Math.max(0, j - 1)];
			const [r1, y1] = profile[Math.min(profile.length - 1, j + 1)];
			let [nr, ny] = [y1 - y0, -(r1 - r0)];
			const len = Math.hypot(nr, ny) || 1;
			[nr, ny] = [nr / len, ny / len];
			normals.push(nr * c, ny, nr * s);
		}
	}
	const n = profile.length;
	for (let i = 0; i < segments; i++) {
		for (let j = 0; j < n - 1; j++) {
			const a = i * n + j;
			const b = (i + 1) * n + j;
			indices.push(a, a + 1, b, b, a + 1, b + 1);
		}
	}
	return { name, positions, normals, indices };
}

const vaseProfile: [number, number][] = [];
for (let k = 0; k <= 16; k++) {
	const t = k / 16;
	vaseProfile.push([0.32 + 0.22 * Math.sin(t * Math.PI * 1.15) - 0.1 * t, 0.12 + t * 1.3]);
}
vaseProfile.unshift([0, 0.12]);
const parts = [
	lathe('base', [[0, 0], [0.55, 0], [0.6, 0.04], [0.6, 0.08], [0.55, 0.12], [0, 0.12]], 40),
	lathe('vase', vaseProfile, 40),
];

const views: { byteOffset: number; byteLength: number; target: number }[] = [];
const accessors: object[] = [];
const chunks: Buffer[] = [];
let offset = 0;
function push(data: Buffer, target: number): number {
	const pad = (4 - (data.length % 4)) % 4;
	views.push({ byteOffset: offset, byteLength: data.length, target });
	chunks.push(data, Buffer.alloc(pad));
	offset += data.length + pad;
	return views.length - 1;
}

const meshes = parts.map((p) => {
	const pos = Buffer.from(new Float32Array(p.positions).buffer);
	const nor = Buffer.from(new Float32Array(p.normals).buffer);
	const idx = Buffer.from(new Uint16Array(p.indices).buffer);
	const min = [0, 1, 2].map((k) => Math.min(...p.positions.filter((_, i) => i % 3 === k)));
	const max = [0, 1, 2].map((k) => Math.max(...p.positions.filter((_, i) => i % 3 === k)));
	const count = p.positions.length / 3;
	accessors.push({ bufferView: push(pos, 34962), componentType: 5126, count, type: 'VEC3', min, max });
	const position = accessors.length - 1;
	accessors.push({ bufferView: push(nor, 34962), componentType: 5126, count, type: 'VEC3' });
	const normal = accessors.length - 1;
	accessors.push({ bufferView: push(idx, 34963), componentType: 5123, count: p.indices.length, type: 'SCALAR' });
	return { name: p.name, primitives: [{ attributes: { POSITION: position, NORMAL: normal }, indices: accessors.length - 1 }] };
});

const bin = Buffer.concat(chunks);
const gltf = {
	asset: { version: '2.0', generator: 'genui tests/assets/make-glb.ts' },
	scene: 0,
	scenes: [{ nodes: [0, 1] }],
	nodes: parts.map((p, i) => ({ name: p.name, mesh: i })),
	meshes,
	accessors,
	bufferViews: views.map((v) => ({ buffer: 0, ...v })),
	buffers: [{ byteLength: bin.length }],
};
let json = Buffer.from(JSON.stringify(gltf));
json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 0x20)]);
const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0); // "glTF"
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + json.length + 8 + bin.length, 8);
const chunk = (len: number, type: number) => {
	const b = Buffer.alloc(8);
	b.writeUInt32LE(len, 0);
	b.writeUInt32LE(type, 4);
	return b;
};
const glb = Buffer.concat([header, chunk(json.length, 0x4e4f534a), json, chunk(bin.length, 0x004e4942), bin]);
const out = join(import.meta.dir, 'model.glb');
await Bun.write(out, glb);
console.log(`${out}: ${glb.length} bytes`);
