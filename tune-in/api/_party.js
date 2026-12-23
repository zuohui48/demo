// Party mode: 3–10 players. Each round one player gives a clue; everyone else guesses on
// their own phone at the same time. Closest guess wins a bonus; the clue-giver earns the
// average of the guessers' points. Files starting with "_" are not routes on Vercel.
module.exports = (h) => {
  const { redis, httpError, clamp, score, drawCard, cleanName, save, load, claim, TTL } = h;
  const MIN_PLAYERS = 3, MAX_PLAYERS = 10;
  const TURN_OPTIONS = [1, 2, 3];
  const guessKey = code => `tunein:guesses:${code}`;

  const seat = (room, pid) => room.players.findIndex(p => p.pid === pid);
  const psychicSeat = room => room.round % room.players.length;

  function startRound(room) {
    drawCard(room);
    room.target = 8 + Math.random() * 164;
    room.clue = "";
    room.phase = "clue";
  }

  // Each guesser's needle is one field of a hash: pid -> {g: game, r: round, d: degrees, l: locked}
  async function readGuesses(room) {
    const flat = await redis(["HGETALL", guessKey(room.code)]) || [];
    const out = {};
    for (let i = 0; i < flat.length; i += 2) {
      try {
        const e = JSON.parse(flat[i + 1]);
        if (e.g === room.game && e.r === room.round) out[flat[i]] = e;
      } catch {}
    }
    return out;
  }
  const writeGuess = (code, pid, entry) =>
    redis(["HSET", guessKey(code), pid, JSON.stringify(entry)]).then(() => redis(["EXPIRE", guessKey(code), TTL]));

  function scores(room) {
    const s = room.players.map(() => 0);
    for (const h of room.history) {
      if (h.psychic < s.length) s[h.psychic] += h.psyPoints;
      for (const r of h.results) if (r.seat < s.length) s[r.seat] += r.points + r.bonus;
    }
    return s;
  }

  function view(room, pid, guesses = {}) {
    const you = seat(room, pid);
    const psy = psychicSeat(room);
    const live = room.phase === "clue" || room.phase === "guess";
    const sc = scores(room);
    const guessers = room.players.length - 1;
    const entries = room.players.map((p, i) => ({ seat: i, e: guesses[p.pid] })).filter(x => x.e && x.seat !== psy);
    let needles = null;
    if (room.phase === "guess") {
      // The clue-giver watches everyone's needle; a guesser only ever gets their own.
      needles = (you === psy ? entries : entries.filter(x => x.seat === you))
        .map(x => ({ seat: x.seat, deg: x.e.d, locked: !!x.e.l }));
    }
    return {
      mode: "party", code: room.code, v: room.v, game: room.game, phase: room.phase,
      round: room.round, rounds: room.rounds, turns: room.turns,
      players: room.players.map((p, i) => ({ name: p.name, score: sc[i] })),
      you, host: 0, psychic: psy,
      card: room.card, clue: room.clue,
      target: (room.phase === "reveal" || room.phase === "end" || (live && you === psy)) ? room.target : null,
      needles, lockedCount: entries.filter(x => x.e.l).length, guessers,
      history: room.history,
    };
  }

  async function create(b, pid) {
    const turns = TURN_OPTIONS.includes(+b.turns) ? +b.turns : 1;
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    for (let tries = 0; tries < 20; tries++) {
      const code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");
      const room = { mode: "party", code, v: 1, game: 1, turns, rounds: 0, round: 0, phase: "lobby",
        players: [{ pid, name: cleanName(b.name) || "Player 1" }], deck: [], card: null, target: null, clue: "", history: [] };
      const ok = await redis(["SET", h.roomKey(code), JSON.stringify(room), "NX", "EX", TTL]);
      if (ok === "OK") return view(room, pid);
    }
    throw httpError(503, "Couldn't find a free room code. Try again.");
  }

  // Needle updates while dragging: a single write, no read.
  async function move(b, pid) {
    const code = h.checkCode(b.code);
    await writeGuess(code, pid, { g: +b.game || 0, r: +b.round || 0, d: +clamp(+b.guess || 0, 0, 180).toFixed(1), l: 0 });
    return { ok: true };
  }

  // Score the round. Called when the last guesser locks in, or when the clue-giver or host reveals early.
  async function finishRound(code, game, round) {
    if (!(await claim(`${code}:party:${game}:reveal:${round}`))) return;
    const room = await load(code);
    if (room.phase !== "guess" || room.game !== game || room.round !== round) return;
    const guesses = await readGuesses(room);
    const psy = psychicSeat(room);
    const results = room.players.map((p, i) => {
      if (i === psy) return null;
      const e = guesses[p.pid];
      return { seat: i, guess: e ? e.d : null, locked: !!(e && e.l), points: e ? score(room.target, e.d) : 0, bonus: 0 };
    }).filter(Boolean);
    // +1 for the closest guess (ties share it), but only if it landed in a scoring zone
    const guessed = results.filter(r => r.guess != null && r.points > 0);
    if (guessed.length) {
      const best = Math.min(...guessed.map(r => Math.abs(r.guess - room.target)));
      guessed.forEach(r => { if (Math.abs(r.guess - room.target) - best < 0.05) r.bonus = 1; });
    }
    const psyPoints = results.length ? Math.round(results.reduce((a, r) => a + r.points, 0) / results.length) : 0;
    room.history.push({ psychic: psy, card: room.card, clue: room.clue, target: room.target, results, psyPoints });
    room.phase = "reveal";
    await save(room);
  }

  function advance(room) {
    room.round++;
    if (room.round >= room.rounds) room.phase = "end"; else startRound(room);
  }

  async function act(room, b, pid) {
    const you = seat(room, pid);
    const psy = psychicSeat(room);

    if (b.action === "join") {
      if (you >= 0) return view(room, pid, await readGuesses(room));
      if (room.phase !== "lobby") throw httpError(409, "This game has already started. Ask the host to start a new room.");
      if (room.players.length >= MAX_PLAYERS) throw httpError(409, `This room is full (${MAX_PLAYERS} players).`);
      room.players.push({ pid, name: cleanName(b.name) || `Player ${room.players.length + 1}` });
      await save(room);
      return view(room, pid);
    }
    if (you < 0) throw httpError(403, "You're not a player in this room.");
    const isHost = you === 0;
    // A stale or repeated click: answer with the current room and write nothing.
    const unchanged = async () => view(room, pid, room.phase === "guess" ? await readGuesses(room) : {});

    switch (b.action) {
      case "start":
        if (!isHost) throw httpError(403, "Only the host can start the game.");
        if (room.phase !== "lobby") return unchanged();
        if (room.players.length < MIN_PLAYERS) throw httpError(409, `Party mode needs at least ${MIN_PLAYERS} players.`);
        room.rounds = room.players.length * room.turns;
        startRound(room);
        break;
      case "reroll":
        if (room.phase !== "clue" || you !== psy) throw httpError(409, "Only the clue-giver can change the spectrum, before giving a clue.");
        drawCard(room);
        break;
      case "clue":
        if (room.phase !== "clue" || you !== psy) throw httpError(409, "It's not your turn to give a clue.");
        room.clue = String(b.clue || "").trim().slice(0, 60);
        room.phase = "guess";
        break;
      case "skip": // host moves past a clue-giver who has gone quiet
        if (!isHost || room.phase !== "clue" || +b.round !== room.round) return unchanged();
        if (!(await claim(`${room.code}:party:${room.game}:skip:${room.round}`))) return view(await load(room.code), pid);
        advance(room);
        break;
      case "lock": {
        if (room.phase !== "guess" || you === psy) throw httpError(409, "It's not your turn to guess.");
        await writeGuess(room.code, pid, { g: room.game, r: room.round, d: +clamp(+b.guess || 0, 0, 180).toFixed(1), l: 1 });
        const guesses = await readGuesses(room);
        const allIn = room.players.every((p, i) => i === psy || (guesses[p.pid] && guesses[p.pid].l));
        if (allIn) await finishRound(room.code, room.game, room.round);
        const fresh = await load(room.code);
        return view(fresh, pid, fresh.phase === "guess" ? await readGuesses(fresh) : {});
      }
      case "reveal": // clue-giver or host doesn't want to wait for the last guessers
        if (room.phase !== "guess" || !(you === psy || isHost)) return unchanged();
        await finishRound(room.code, room.game, room.round);
        return view(await load(room.code), pid);
      case "next":
        if (room.phase !== "reveal" || +b.round !== room.round) return unchanged();
        if (!(await claim(`${room.code}:party:${room.game}:next:${room.round}`))) return view(await load(room.code), pid);
        advance(room);
        break;
      case "again":
        if (room.phase !== "end" || +b.game !== room.game) return unchanged();
        if (!(await claim(`${room.code}:party:again:${room.game}`))) return view(await load(room.code), pid);
        room.game++; room.round = 0; room.history = [];
        room.rounds = room.players.length * room.turns;
        startRound(room);
        break;
      default:
        throw httpError(400, "Unknown action.");
    }
    await save(room);
    return view(room, pid, room.phase === "guess" ? await readGuesses(room) : {});
  }

  return { create, move, act, view, readGuesses };
};
