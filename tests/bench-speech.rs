// Run via sh tests/bench-history.sh --split, in a temporary copy of the baseline.
#[allow(dead_code)]
mod current;
#[allow(dead_code)]
#[path = "../src/text.rs"]
mod original;

fn main() {
    for pairs in [128, 512, 1024, 8192] {
        let text = "Dr. Smith paid 3.5 dollars. 「今天天气真好！」 ".repeat(pairs);
        let expected = ["Dr. Smith paid 3.5 dollars.", "「今天天气真好！」"].repeat(pairs);
        let mut samples = [Vec::new(), Vec::new()];
        for run in 0..10 {
            for i in [run % 2, 1 - run % 2] {
                let start = std::time::Instant::now();
                let pieces = if i == 0 {
                    let mut s = original::Splitter::new();
                    let mut pieces = s.push(&text);
                    pieces.extend(s.finish());
                    pieces
                } else {
                    let mut s = current::Splitter::new();
                    let mut pieces = s.push(&text);
                    pieces.extend(s.finish());
                    pieces
                };
                let ms = start.elapsed().as_secs_f64() * 1000.0;
                assert_eq!(pieces, expected);
                if run > 0 {
                    samples[i].push(ms);
                }
            }
        }
        let [old, new] = samples.map(|mut ns| {
            ns.sort_by(f64::total_cmp);
            ns[4]
        });
        println!(
            "{} sentences: {old:.4} -> {new:.4} ms ({:.2}x)",
            pairs * 2,
            old / new
        );
    }
}
