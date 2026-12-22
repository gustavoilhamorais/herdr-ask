// Voice notes to text, through any service with OpenAI's transcription API, local or remote.
export const options = {
  "transcribe-url": { type: "string" },
  "transcribe-model": { type: "string" },
  "transcribe-language": { type: "string" },
};

const EXTENSIONS = { "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/webm": "webm" };

/** Returns `transcribe({ bytes, type }, signal)`, or undefined when it's off. */
export function create(values, { key = process.env.HERDR_ASK_TRANSCRIBE_KEY, timeout = 300_000 } = {}) {
  const { "transcribe-url": base, "transcribe-model": model, "transcribe-language": language } = values;
  if (!base) {
    if (model || language) throw new Error("--transcribe-model and --transcribe-language need --transcribe-url");
    return undefined;
  }
  if (!URL.canParse(base) || !/^https?:$/.test(new URL(base).protocol)) throw new Error("--transcribe-url should look like http://127.0.0.1:8000/v1");
  if (!model) throw new Error("--transcribe-url needs --transcribe-model");
  if (!values["notify-replies"]) throw new Error("--transcribe-url needs --notify-replies");
  const url = `${base.replace(/\/+$/, "")}/audio/transcriptions`;

  return async function transcribe({ bytes, type }, signal) {
    const mime = type.split(";")[0].trim();
    const form = new FormData();
    form.set("file", new Blob([bytes], { type: mime }), `voice.${EXTENSIONS[mime] ?? "ogg"}`);
    form.set("model", model);
    form.set("response_format", "json");
    if (language) form.set("language", language);
    const limit = AbortSignal.timeout(timeout);
    const response = await fetch(url, {
      method: "POST",
      body: form,
      headers: key ? { authorization: `Bearer ${key}` } : {},
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    if (!response.ok) throw Object.assign(new Error("transcription failed"), { code: `HTTP ${response.status}` });
    return String((await response.json()).text ?? "").trim();
  };
}
