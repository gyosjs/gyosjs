export function retainedIndices(order: number[]): Set<number> {
	// Patience sorting: indices of a longest increasing subsequence, O(n log n).
	const tails: number[] = [],
		predecessors = new Array<number>(order.length).fill(-1);
	for (let i = 0; i < order.length; i++) {
		let low = 0,
			high = tails.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (order[tails[middle]] < order[i]) low = middle + 1;
			else high = middle;
		}
		if (low > 0) predecessors[i] = tails[low - 1];
		tails[low] = i;
	}
	const retained = new Set<number>();
	for (let i = tails[tails.length - 1]; i >= 0; i = predecessors[i]) retained.add(i);
	return retained;
}
