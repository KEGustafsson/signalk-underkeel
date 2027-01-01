// The berth buttons of the details panel: one makes the place the boat is moored at a silent area,
// the other takes that away again.
const UKC = globalThis.UKC;

async function ask(method) {
  try {
    const res = await fetch(`${UKC.API}/berth`, {
      method,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000)
    });
    return UKC.berthReply(res.status, await res.json().catch(() => null));
  } catch (err) {
    console.warn("under-keel berth", err);
    return { ok: false, text: "The plugin did not answer: it may or may not be done." };
  }
}

/**
 * Wires the buttons `mark` and `remove`. Each says in `note` what came of it and then calls `done`
 * with the id of the area it made, if any. Returns the call that shows the one the status offers
 * in its `mooringZones`, or neither.
 */
export function berthButtons({ mark, remove, note }, done) {
  const wire = (button, method) =>
    button.addEventListener("click", async () => {
      button.disabled = true;
      const reply = await ask(method);
      note.textContent = reply.text;
      button.disabled = false;
      if (reply.ok) {
        button.hidden = true;
      }
      done(reply.area);
    });
  wire(mark, "POST");
  wire(remove, "DELETE");
  return (zones) => {
    mark.hidden = !zones?.offer;
    remove.hidden = !zones?.berth;
  };
}
