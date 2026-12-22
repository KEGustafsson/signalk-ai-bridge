# Lookup trial

Should Ask AI let the model look things up, instead of sending it the paths you
ticked? This trial answers that on your own boat, with your own model, before
anything in the plugin is changed.

It asks about twenty questions, each in three ways:

- **Today:** the plugin's own code, with your saved path selection and settings.
- **Everything ticked:** the same code with every path selected. It needs no
  change to the plugin, so it is what lookups have to beat. What does not fit in
  the context window is left out.
- **Lookups:** the model starts with almost nothing and calls five read-only
  lookups: find readings by everyday words, read values, history, active alarms,
  and what Watchkeeper finds unusual.

The right answers are worked out from the boat's live data just before each
question. The questions fit the boat: what it has no reading for is not asked,
except for two about things it does not have, where the only right answer is
"not available".

The trial only reads. It changes nothing on the server or in the plugin's
settings, and it is not part of the published package.

## Run it

You need Node.js 22.12 or later and Ollama with a model that can call tools, such
as the `gemma4:e2b-it-qat` the plugin already uses. Run it on the Signal K
machine, or on any computer that reaches both Signal K and Ollama.

```bash
git clone https://github.com/KEGustafsson/signalk-ai-bridge.git
```

```bash
cd signalk-ai-bridge && npm install --omit=dev
```

If Signal K security is on, it needs a login; read-only is enough. This makes a
token that lasts a day for the user `reader` and keeps it off the screen:

```bash
export SIGNALK_TOKEN="$(signalk-generate-token -u reader -e 1d -s ~/.signalk/security.json)"
```

Then, on the Signal K machine:

```bash
node trial/run.mjs
```

From another computer, say where both servers are. A login token is only sent
over https, unless you add `--allow-http` on a network you trust:

```bash
node trial/run.mjs --signalk https://<address>:3443 --ollama http://<address>:11434
```

Ollama itself has no https, so questions and boat data, the position included, go
to it unencrypted, as they do from the plugin. On a network you do not trust, run
the trial on the computer Ollama is on.

To see it work
without a boat, use `--demo`: it needs only the model. `--readings 600` makes the
made-up boat as large as yours.

Leave the plugin alone while it runs, so that the two do not wait for each other
on the GPU. The report is rewritten after every answer, so stopping early keeps
what is done, without a verdict.

| Option | |
| --- | --- |
| `--questions my.json` | Your own questions, asked first (see below) |
| `--count 30` | How many questions, 20 by default |
| `--paths a,b` | Ticked paths to use for today's method instead of the saved ones |
| `--history on` / `off` | History in today's method, whatever the plugin is set to |
| `--history-url <url>` | The Signal K server to read history from, when the trial asks for it |
| `--only lookup` | One method alone: `today`, `everything` or `lookup` |
| `--ollama <url>`, `--model <name>` | Instead of the plugin's own settings. The address is needed when Signal K is on another computer over plain http, or its model server is on that computer. When the plugin cannot be read, Ollama on this computer is asked |
| `--allow-http` | Trust the network: send the login token to another computer unencrypted, and take the model and history servers' addresses from it |

Your own questions are the most telling ones. Each names the paths whose values
the answer should hold, or says that the boat has no such thing:

```json
[
  { "question": "How warm is the engine room?", "paths": ["environment.inside.engineRoom.temperature"] },
  { "question": "How much LPG is left?", "absent": true }
]
```

## Read the result

The report goes to `trial-results/<time>/report.md`, with the raw answers in
`results.json` beside it. If a run was stopped before its report was up to date,
`node trial/run.mjs --report trial-results/<time>` makes it again. **It holds your boat's data, its position included**, so
look before you share it. Only your user can read the folder, and it is not
committed.

Each answer is marked:

| | |
| --- | --- |
| right | Everything asked for is there |
| partly | Some of it is |
| missed | It said "not available", but the boat has it |
| **wrong** | It said something else: the one that could mislead you |
| unclear | It names the alarm or finding, but with a "no" or the like that rules cannot place |

The marking is automatic and can misread an answer, so read the ones not marked
right. "Ticked?" says whether today's method had the data at all.

An unclear answer is for you to read. Until then its question is left out of the
comparison, for every way. Change its `verdict` in `results.json` to `right`,
`partly` or `wrong`, and make the report again with `--report`, as above.

Lookups pass, and are worth building in, when all five hold:

1. they are right more often than both other ways;
2. where today's paths hold the data, they lose at most one question that today
   gets right, whatever they gain on others;
3. they are wrong no more often than either;
4. they break down (an error or a time-out) on at most one question in ten;
5. a typical answer takes at most 60 seconds.

There is no verdict when more than one question in five was not answered every
way, because something failed or timed out, its data went away, or an answer is
still to be read.

If they do not, and ticking everything beats today's selection, the report says
so: that is a change you can make in the panel now.

## What it cannot tell

- One run is about twenty answers. A difference of one or two can be chance.
- The plugin does not report its **Instructions to the model** setting, so all
  three run with the default ones.
- With a history server of its own, the plugin's key for it is not known here: put
  it in `SIGNALK_AI_BRIDGE_HISTORY_API_KEY`, and give the server's address with
  `--history-url`. The key is only sent to an address you gave or to this computer.
- The lookups also give values in friendlier units (bar, litres, %) than today's
  method. That is part of what is being tried, not of looking things up.
- Speed is only meaningful on the computer that would answer aboard.
