// The "This is my berth" button of the details panel: makes the place the boat is moored at a
// silent area.
const UKC = globalThis.UKC;

async function markBerth() {
  try {
    const res = await fetch(`${UKC.API}/berth`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(8000)
    });
    return UKC.berthReply(res.status, await res.json().catch(() => null));
  } catch (err) {
    console.warn("under-keel berth", err);
    return { ok: false, text: "The plugin did not answer: the berth may or may not be marked." };
  }
}

/**
 * Wires `button`, which says in `note` what came of it and then calls `done` with the id of the
 * area it made, if any. Returns the call that offers the button or takes it away.
 */
export function berthButton(button, note, done) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    const reply = await markBerth();
    note.textContent = reply.text;
    button.disabled = false;
    if (reply.ok) {
      button.hidden = true;
    }
    done(reply.area);
  });
  return (offered) => {
    button.hidden = !offered;
  };
}
