import assert from 'node:assert/strict';
import { rollup } from 'rollup';
import configs from '../rollup.config.js';

const build = configs.find(config => config.output.file === 'dist/gyos.auto.min.js');
assert(build, 'Standard minified auto build is required.');
const { output, plugins, ...input } = build;

// Add marks to the generated JS before minification. Do not modify source,
// the packaged build, or any of its public hooks.
const phases = [
	['parse', 'const doc = html', 'const matchedSource ='],
	['cleanup', 'transaction.persistedFocus = trackPersistedFocus(target);', 'cleanupTarget(target);', true],
	['swap', "const normalized = (mode || 'inner').toLowerCase();", 'options.onCommitted?.(result,'],
	['importDom', 'const incoming = document.importNode(src, true);', 'const incoming = document.importNode(src, true);', true],
	['morph', 'morph(target, incoming);', 'morph(target, incoming);', true],
	['mount', 'mountAll(mountRoots.length > 0 ? mountRoots : undefined);', 'mountAll(mountRoots.length > 0 ? mountRoots : undefined);', true],
];

if (process.argv.includes('--mount-detail')) {
	// The inventory fixture mounts one scope with no structural branches.
	phases.push(
		['scopeScan', 'const hasAutoScope =', 'candidates.sort((a, b) => getDepth(b) - getDepth(a));'],
		['template', 'processParse(el, scope);', 'processParse(el, scope);', true],
		['templateWalk', 'const allElements = [\n', 'if (fromStructural && mountFunction) {'],
		['structurals', 'processStructuralDirectives(allElements, scope);', 'processStructuralDirectives(allElements, scope);', true],
		['attributes', 'allElements.forEach(el => {', 'processTextNodes(element, scope);'],
		['text', 'processTextNodes(element, scope);', 'processTextNodes(element, scope);', true],
		['events', 'processEvents(element, scope);', 'processEvents(element, scope);', true],
		['effects', 'flushEffectCollection();', 'flushEffectCollection();', true],
	);
}

function position(code, anchor) {
	const index = code.indexOf(anchor);
	assert(index >= 0 && index === code.lastIndexOf(anchor), `Expected one phase anchor: ${anchor}`);
	return index;
}

const annotate = {
	name: 'gyos-ssr-navigation-probe',
	renderChunk(code) {
		for (const [name, begin, end, after] of phases) {
			const start = position(code, begin);
			const stop = position(code, end) + (after ? end.length : 0);
			assert(stop > start);
			const timer = `ssrProbeStart_${name}`;
			const capture = `if (globalThis.ssrProbe?.phase) globalThis.ssrProbe.phase.${name} = performance.now() - ${timer};`;
			code = code.slice(0, start) + `const ${timer} = performance.now();\n`
				+ code.slice(start, stop) + `\n${capture}\n` + code.slice(stop);
		}
		return { code, map: null };
	},
};

const minifier = plugins.findIndex(plugin => plugin.name === 'gyos-terser');
assert(minifier >= 0, 'Insert the phase marks before minification.');
const bundle = await rollup({ ...input, plugins: [...plugins.slice(0, minifier), annotate, ...plugins.slice(minifier)] });
try {
	await bundle.write({ ...output, file: 'test-results/gyos.ssr-probe.min.js' });
} finally {
	await bundle.close();
}
