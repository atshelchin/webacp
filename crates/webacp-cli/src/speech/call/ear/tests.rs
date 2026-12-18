use super::*;

fn barge_all(b: &mut Barge, levels: &[f32], playing: bool, t0: f64) -> Vec<Option<Verdict>> {
    levels
        .iter()
        .enumerate()
        .map(|(k, &l)| b.feed(l, t0 + k as f64 * FRAME_MS, playing))
        .collect()
}

fn rep(v: f32, n: usize) -> Vec<f32> {
    vec![v; n]
}

#[test]
fn barge_ducks_then_interrupts_and_a_knock_lets_go() {
    let mut b = Barge::default();
    let out = barge_all(&mut b, &[rep(0.0, 20), rep(0.5, 20)].concat(), true, 0.0);
    assert_eq!(out.iter().position(|v| *v == Some(Verdict::Duck)), Some(20));
    let at = out
        .iter()
        .position(|v| *v == Some(Verdict::Interrupt))
        .unwrap();
    let ms = (at - 20 + 1) as f64 * FRAME_MS;
    assert!(
        (BARGE_CONFIRM_MS..BARGE_CONFIRM_MS + FRAME_MS).contains(&ms),
        "{ms}"
    );
    let mut knock = Barge::default();
    let k = barge_all(
        &mut knock,
        &[rep(0.0, 20), rep(0.7, 2), rep(0.0, 20)].concat(),
        true,
        0.0,
    );
    let k: Vec<_> = k.into_iter().flatten().collect();
    assert_eq!(k, vec![Verdict::Duck, Verdict::Release]);
}

#[test]
fn barge_its_own_echo_is_learned_not_taken() {
    let mut grace = Barge::default();
    let n = (BARGE_GRACE_MS / FRAME_MS) as usize;
    assert!(
        barge_all(&mut grace, &rep(0.3, n), true, 0.0)
            .iter()
            .all(Option::is_none)
    );
    let mut echo = Barge::default();
    let ringing: Vec<f32> = (0..200)
        .map(|k| 0.1 + 0.1 * (k as f32 / 3.0).sin().abs())
        .collect();
    assert!(
        barge_all(&mut echo, &ringing, true, 0.0)
            .iter()
            .all(Option::is_none)
    );
    assert!(echo.threshold(0.0) > BARGE_IN);
    let louder = barge_all(&mut echo, &rep(0.6, 20), true, 200.0 * FRAME_MS);
    assert!(louder.contains(&Some(Verdict::Interrupt)));
}

#[test]
fn barge_someone_starting_softly_is_not_taken_for_the_echo() {
    let mut b = Barge::default();
    let rising: Vec<f32> = (0..20).map(|k| 0.06 + 0.3 * k as f32 / 20.0).collect();
    let out = barge_all(
        &mut b,
        &[rep(0.02, 40), rising, rep(0.36, 30)].concat(),
        true,
        0.0,
    );
    let at = out
        .iter()
        .position(|v| *v == Some(Verdict::Interrupt))
        .expect("taken");
    assert!(at - 40 < 40);
}

#[test]
fn barge_a_growing_echo_is_followed() {
    let louder: Vec<f32> = (0..125)
        .map(|k| (0.04 + 0.26 * k as f32 / 125.0) * (0.6 + 0.4 * (k as f32 / 2.0).sin().abs()))
        .collect();
    assert!(
        !barge_all(&mut Barge::default(), &louder, true, 0.0).contains(&Some(Verdict::Interrupt))
    );
    let late = [rep(0.0, 15), louder].concat();
    assert!(
        !barge_all(&mut Barge::default(), &late, true, 0.0).contains(&Some(Verdict::Interrupt))
    );
}

#[test]
fn gate_on_at_speech_on_held_to_speech_off() {
    let mut g = Gate::default();
    assert_eq!(g.feed(0.5, 0.05), 0.0);
    assert_eq!(g.feed(0.5, 0.9), 0.5);
    assert_eq!(g.feed(0.5, (SPEECH_ON + SPEECH_OFF) / 2.0), 0.5);
    assert_eq!(g.feed(0.5, SPEECH_OFF - 0.05), 0.0);
    assert_eq!(g.feed(0.5, (SPEECH_ON + SPEECH_OFF) / 2.0), 0.0);
    // A fan at 0.2: a voice at 0.3 still passes.
    let mut fan = Gate::default();
    for _ in 0..300 {
        fan.feed(0.2, 0.0);
    }
    assert!((0..10).all(|_| fan.feed(0.3, 0.95) > 0.0));
}

#[test]
fn turns_a_pause_gone_on_from_waits_longer() {
    let mut t = Turns::new(END_SILENCE_MS, Patience::new(END_SILENCE_MS));
    let mut now = 0.0;
    let mut feed = |t: &mut Turns, level: f32, ms: f64| {
        let mut over = false;
        let end = now + ms;
        while now < end {
            over |= t.feed(level, now);
            now += FRAME_MS;
        }
        over
    };
    assert!(!feed(&mut t, 0.5, 300.0));
    assert!(!feed(&mut t, 0.0, 600.0));
    assert!(!feed(&mut t, 0.5, 300.0));
    assert_eq!(
        t.silence_ms,
        END_SILENCE_MS + Patience::new(END_SILENCE_MS).hesitation_step_ms
    );
    assert!(!feed(&mut t, 0.0, END_SILENCE_MS + 100.0));
    assert!(feed(&mut t, 0.0, 300.0));
}

#[test]
fn patience_never_shorter_than_chosen() {
    for pause in [1000.0, 1500.0, 3000.0, 8000.0] {
        let p = Patience::new(pause);
        assert_eq!(p.end_silence_ms, pause);
        assert!(p.turn_max_ms > pause && p.max_end_ms > pause);
        assert_eq!(Turns::new(pause, p).wait(), pause);
    }
}

#[test]
fn a_long_pause_is_sent_whole() {
    // Quiet, 1 s of words, 2 s to think, 1 s more, then the end of the turn (3 s pause chosen).
    let mut s = Script::new(3000.0);
    s.run(0.003, 0.01, 1000.0, NOBODY);
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.run(0.003, 0.01, 2000.0, NOBODY);
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.run(0.003, 0.01, 4000.0, NOBODY);
    let turns = s.turns();
    assert_eq!(turns.len(), 1);
    let secs = turns[0] as f64 / 16_000.0;
    assert!(
        (4.6..4.8).contains(&secs),
        "0.4 s before, 4 s, 0.3 s after: {secs}"
    );
}

/// The whole ear on frames whose level and chance are given (Silero not run).
struct Script {
    ear: Ear,
    heard: Vec<(f64, Heard)>,
}

impl Script {
    fn new(pause: f64) -> Script {
        Script {
            ear: Ear::new(pause),
            heard: Vec::new(),
        }
    }
    fn run(&mut self, level: f32, p: f32, ms: f64, floor: Floor) {
        for _ in 0..(ms / FRAME_MS).round() as usize {
            self.ear
                .take
                .extend(std::iter::repeat_n((level * 8192.0) as i16, CHUNK));
            self.ear.step(level, p, floor);
            let now = self.ear.now();
            self.heard.extend(self.ear.out.drain(..).map(|h| (now, h)));
        }
    }
    fn turns(&self) -> Vec<usize> {
        self.heard
            .iter()
            .filter_map(|(_, h)| match h {
                Heard::Turn { audio } => Some(audio.len()),
                _ => None,
            })
            .collect()
    }
}

const NOBODY: Floor = Floor {
    playing: false,
    agent: false,
};
const SPEAKING: Floor = Floor {
    playing: true,
    agent: true,
};

#[test]
fn a_turn_ends_after_the_chosen_pause_and_keeps_only_the_words() {
    let mut s = Script::new(1500.0);
    s.run(0.003, 0.01, 2000.0, NOBODY);
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.run(0.003, 0.01, 1400.0, NOBODY);
    assert!(s.turns().is_empty(), "not before the pause is over");
    s.run(0.003, 0.01, 300.0, NOBODY);
    let turns = s.turns();
    assert_eq!(turns.len(), 1);
    // ~0.4 s before, 1 s of words, 0.3 s after.
    let secs = turns[0] as f64 / 16_000.0;
    assert!((1.5..1.9).contains(&secs), "{secs}");
    assert_eq!(s.heard.first().map(|h| &h.1), Some(&Heard::Hearing(true)));
}

#[test]
fn a_longer_pause_chosen_waits_for_the_thought() {
    let mut quick = Script::new(1500.0);
    let mut slow = Script::new(3000.0);
    for s in [&mut quick, &mut slow] {
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 2500.0, NOBODY);
        s.run(0.4, 0.95, 1000.0, NOBODY);
        s.run(0.003, 0.01, 4000.0, NOBODY);
    }
    assert_eq!(quick.turns().len(), 2);
    assert_eq!(slow.turns().len(), 1);
}

#[test]
fn a_shorter_pause_chosen_before_they_talk_is_kept_during_a_turn_only_longer() {
    let mut s = Script::new(END_SILENCE_MS);
    s.ear.set_pause(1000.0);
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.ear.set_pause(500.0);
    s.run(0.003, 0.01, 1100.0, NOBODY);
    assert_eq!(
        s.turns().len(),
        1,
        "1 s chosen before: their turn ends after 1 s, not 1.5 s nor 0.5 s"
    );
}

#[test]
fn a_cough_is_nothing() {
    let mut s = Script::new(1500.0);
    s.run(0.4, 0.95, 128.0, NOBODY);
    s.run(0.003, 0.01, 3000.0, NOBODY);
    assert!(s.turns().is_empty());
    let shown: Vec<_> = s.heard.iter().map(|h| h.1.clone()).collect();
    assert_eq!(shown, vec![Heard::Hearing(true), Heard::Hearing(false)]);
}

#[test]
fn talking_over_the_agent_ducks_then_takes_the_floor_and_the_words_go_out() {
    let mut s = Script::new(1500.0);
    s.run(0.05, 0.1, 1000.0, SPEAKING); // its echo, faint
    s.run(0.5, 0.95, 160.0, SPEAKING);
    assert!(s.heard.iter().any(|h| h.1 == Heard::Duck));
    s.run(0.5, 0.95, 800.0, SPEAKING);
    assert!(
        s.heard
            .iter()
            .any(|h| h.1 == Heard::Interrupt { continued: false })
    );
    // The agent stopped: the floor is theirs.
    s.run(0.003, 0.01, 1700.0, NOBODY);
    let turns = s.turns();
    assert_eq!(turns.len(), 1);
    assert!(
        turns[0] as f64 / 16_000.0 > 1.0,
        "from just before they began"
    );
}

#[test]
fn the_agents_echo_is_never_the_persons_turn() {
    let mut s = Script::new(1500.0);
    let echo: Vec<f32> = (0..300)
        .map(|k| 0.1 + 0.08 * (k as f32 / 3.0).sin().abs())
        .collect();
    for l in echo {
        s.run(l, 0.9, FRAME_MS, SPEAKING);
    }
    s.run(0.003, 0.01, 3000.0, NOBODY);
    assert!(s.turns().is_empty());
    assert!(
        !s.heard
            .iter()
            .any(|h| matches!(h.1, Heard::Interrupt { .. }))
    );
}

#[test]
fn going_on_right_after_the_words_went_out_is_a_continuation() {
    let mut s = Script::new(1500.0);
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.run(0.003, 0.01, 1700.0, NOBODY);
    assert_eq!(s.turns().len(), 1);
    // The agent prepares its reply (no voice yet); they go on.
    let thinking = Floor {
        playing: false,
        agent: true,
    };
    s.run(0.003, 0.01, 300.0, thinking);
    s.run(0.4, 0.95, 400.0, thinking);
    assert!(
        s.heard
            .iter()
            .any(|h| h.1 == Heard::Interrupt { continued: true })
    );
    assert!(s.ear.learned > 0.0, "later turns wait longer");
}

#[test]
fn minutes_of_silence_are_not_kept() {
    let mut s = Script::new(1500.0);
    s.run(0.003, 0.01, 125_000.0, NOBODY);
    assert!(s.ear.take.len() < 16_000 * 10);
}

#[test]
fn a_tap_ends_the_turn_when_auto_is_off() {
    let mut s = Script::new(1500.0);
    s.ear.auto = false;
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.run(0.003, 0.01, 10_000.0, NOBODY);
    assert!(s.turns().is_empty());
    let (sent, out) = s.ear.tap();
    assert!(sent);
    assert!(out.iter().any(|h| matches!(h, Heard::Turn { .. })));
}

#[test]
fn real_audio_through_silero() {
    // The ear end to end, Silero included: the test signal's voiced
    // part then silence; whatever it decides, it never panics and the
    // clock follows the audio.
    let x = super::super::silero::tests::signal();
    let pcm: Vec<i16> = x.iter().map(|v| (v * 32767.0) as i16).collect();
    let mut ear = Ear::new(1000.0);
    ear.hear(&pcm[..1000], NOBODY);
    ear.hear(&pcm[1000..], NOBODY);
    assert_eq!(ear.frames as usize, pcm.len() / CHUNK);
}

#[test]
fn wake_and_tap_modes_duck_and_probe_or_wait_for_tap() {
    let mut tap = Script::new(1500.0);
    tap.ear.barge_mode = BargeMode::Tap;
    tap.run(0.5, 0.95, 1000.0, SPEAKING);
    assert!(!tap.heard.iter().any(|h| matches!(
        h.1,
        Heard::Duck | Heard::Interrupt { .. } | Heard::Candidate { .. } | Heard::WakeProbe { .. }
    )));

    let mut wake = Script::new(1500.0);
    wake.ear.barge_mode = BargeMode::Wake;
    wake.run(0.45, 0.95, 768.0, SPEAKING);
    assert!(
        wake.heard.iter().any(|h| h.1 == Heard::Duck),
        "wake mode should duck playback as soon as speech starts"
    );
    assert!(
        wake.heard
            .iter()
            .any(|h| matches!(h.1, Heard::WakeProbe { .. })),
        "wake mode should emit an early probe while speech continues"
    );
    assert!(
        !wake
            .heard
            .iter()
            .any(|h| matches!(h.1, Heard::Interrupt { .. })),
        "probe alone must not interrupt until wake-word match"
    );
    wake.run(0.003, 0.01, 700.0, SPEAKING);
    assert!(
        wake.heard
            .iter()
            .any(|h| matches!(h.1, Heard::Candidate { .. }))
    );
    assert!(
        wake.heard.iter().any(|h| h.1 == Heard::Release),
        "candidate completion restores ducked volume when unpromoted"
    );
}

#[test]
fn inter_sentence_pause_does_not_rearm_grace_and_sustained_barge_commits() {
    let mut s = Script::new(1500.0);
    // Agent speaks loudly for 320 ms (past grace), pauses 160 ms between sentences,
    // then resumes speaking while user barges in.
    s.run(0.08, 0.1, 320.0, SPEAKING);
    let pause = Floor {
        playing: false,
        agent: true,
    };
    s.run(0.003, 0.01, 160.0, pause);
    // User speaks cleanly over sentence 2 right from frame 1 — must NOT be swallowed by a reset grace period.
    s.run(0.6, 0.95, 960.0, SPEAKING);
    assert!(
        s.heard
            .iter()
            .any(|h| h.1 == Heard::Interrupt { continued: false }),
        "inter-sentence gap < 500 ms must not reset BARGE_GRACE_MS"
    );
    assert!(
        s.heard.iter().any(|h| h.1 == Heard::CommitBarge),
        "sustained speech after interrupt must emit CommitBarge"
    );
}

#[test]
fn wake_probe_promotes_to_full_turn_without_dropping_audio() {
    let mut s = Script::new(1500.0);
    s.ear.barge_mode = BargeMode::Wake;
    s.run(0.45, 0.95, 768.0, SPEAKING);
    assert!(
        s.heard
            .iter()
            .any(|h| matches!(h.1, Heard::WakeProbe { .. }))
    );

    let promoted = s.ear.promote_wake_to_turn();
    assert!(
        promoted
            .iter()
            .any(|h| matches!(h, Heard::Interrupt { .. }))
    );
    // User continues speaking after the wake word while agent has yielded the floor.
    s.run(0.45, 0.95, 600.0, NOBODY);
    s.run(0.003, 0.01, 1700.0, NOBODY);
    let turns = s.turns();
    assert_eq!(turns.len(), 1);
    assert!(
        turns[0] as f64 / 16_000.0 > 1.2,
        "promoted turn should retain both wake prefix and follow-up command"
    );
}

#[test]
fn a_pause_is_heard_early_twice_and_ending_it_early_sends_no_turn() {
    let mut s = Script::new(1500.0);
    s.run(0.4, 0.95, 1500.0, NOBODY);
    let partials = s
        .heard
        .iter()
        .filter(|(_, h)| matches!(h, Heard::Partial { .. }))
        .count();
    assert!(
        partials >= 1,
        "their words so far are heard while they talk"
    );
    s.run(0.003, 0.01, 800.0, NOBODY);
    let early: Vec<_> = s
        .heard
        .iter()
        .filter_map(|(t, h)| match h {
            Heard::Early {
                utterance,
                mark,
                tier,
                audio,
            } => Some((*t, *utterance, *mark, *tier, audio.len())),
            _ => None,
        })
        .collect();
    assert_eq!(early.len(), 2, "at 30% and 50% of the pause");
    let speech_end = 1500.0;
    assert!(
        (early[0].0 - speech_end - 450.0).abs() <= 64.0,
        "{}",
        early[0].0
    );
    assert!(
        (early[1].0 - speech_end - 750.0).abs() <= 64.0,
        "{}",
        early[1].0
    );
    assert_eq!((early[0].3, early[1].3), (0, 1));
    assert!(early[0].4 >= 16_000, "the words so far");
    let (_, utterance, mark, _, _) = early[1];
    assert!(s.ear.end_early(utterance, mark));
    assert!(!s.ear.hearing());
    s.run(0.003, 0.01, 2000.0, NOBODY);
    assert!(s.turns().is_empty(), "ended early: no turn follows");
    assert!(
        !s.heard.iter().any(|(_, h)| *h == Heard::Hearing(false)),
        "ending early is not \"it was nothing\""
    );
}

#[test]
fn talking_again_after_an_early_hearing_keeps_the_turn() {
    let mut s = Script::new(1500.0);
    s.run(0.4, 0.95, 1000.0, NOBODY);
    s.run(0.003, 0.01, 500.0, NOBODY);
    let (utterance, mark) = s
        .heard
        .iter()
        .find_map(|(_, h)| match h {
            Heard::Early {
                utterance, mark, ..
            } => Some((*utterance, *mark)),
            _ => None,
        })
        .expect("heard early");
    s.run(0.4, 0.95, 600.0, NOBODY);
    assert!(!s.ear.end_early(utterance, mark), "they went on");
    s.run(0.003, 0.01, 2500.0, NOBODY);
    assert_eq!(s.turns().len(), 1, "the whole turn, as before");
    s.ear.auto = false;
    assert!(!s.ear.end_early(utterance, mark));
}

#[test]
fn between_its_sentences_the_rooms_tail_is_not_a_person_but_a_person_is() {
    let mut b = Barge::default();
    // Its voice, echo about 0.2, then a 3 s pause (a tool it runs).
    let mut t = 0.0;
    for v in barge_all(&mut b, &rep(0.2, 60), true, t) {
        assert_ne!(v, Some(Verdict::Interrupt));
    }
    t += 60.0 * FRAME_MS;
    let quiet = barge_all(&mut b, &rep(0.0, 90), false, t);
    assert!(quiet.iter().all(Option::is_none));
    t += 90.0 * FRAME_MS;
    // The room's tail, a little over VOICE_IN, for 400 ms: nothing.
    let tail = barge_all(&mut b, &rep(0.095, 13), false, t);
    assert!(tail.iter().all(Option::is_none), "{tail:?}");
    t += 13.0 * FRAME_MS;
    // A person, loud, for 300 ms: they take the floor.
    let person = barge_all(&mut b, &rep(0.6, 10), false, t);
    assert!(person.contains(&Some(Verdict::Interrupt)), "{person:?}");
}

/// Someone speaking too softly to cut in, over its voice: when they stop, what they said goes to be judged by
/// its words (`Heard::Quiet`), from just before they began; a short sound does not.
#[test]
fn soft_speech_over_its_voice_is_heard_to_its_end() {
    let mut s = Script::new(1500.0);
    s.run(0.04, 0.9, 1000.0, SPEAKING); // its echo, faint
    s.run(0.1, 0.95, 1200.0, SPEAKING); // a person, softly: under the cut-in threshold
    assert!(
        !s.heard
            .iter()
            .any(|h| matches!(h.1, Heard::Duck | Heard::Interrupt { .. }))
    );
    s.run(0.04, 0.9, 800.0, SPEAKING);
    let quiet: Vec<usize> = s
        .heard
        .iter()
        .filter_map(|(_, h)| match h {
            Heard::Quiet { audio } => Some(audio.len()),
            _ => None,
        })
        .collect();
    assert_eq!(
        quiet.len(),
        1,
        "{:?}",
        s.heard.iter().map(|h| h.1.name()).collect::<Vec<_>>()
    );
    assert!(quiet[0] as f64 / 16_000.0 >= 1.2, "{}", quiet[0]);
    // A short sound (a cup set down) over its voice: nothing.
    let mut s = Script::new(1500.0);
    s.run(0.04, 0.9, 1000.0, SPEAKING);
    s.run(0.1, 0.95, 250.0, SPEAKING);
    s.run(0.04, 0.9, 1000.0, SPEAKING);
    assert!(!s.heard.iter().any(|h| matches!(h.1, Heard::Quiet { .. })));
    // Its voice stops while they still speak softly: what they said so far is judged then.
    let mut s = Script::new(1500.0);
    s.run(0.04, 0.9, 1000.0, SPEAKING);
    s.run(0.1, 0.95, 700.0, SPEAKING);
    s.run(0.1, 0.95, 100.0, NOBODY);
    assert!(s.heard.iter().any(|h| matches!(h.1, Heard::Quiet { .. })));
}
