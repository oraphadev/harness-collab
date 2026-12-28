"""Generates docs/assets/demo.svg, the animated illustration at the top of the README.

It is an illustration of one exchange with time compressed, not a recording.
Usage: python3 docs/assets/demo.py docs/assets/demo.svg
"""
import html
DUR = 18.0
FONT = "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace"
FG, DIM, ACC, BG, PANEL, LINE, WARN = '#e6edf3', '#8b949e', '#2dd4bf', '#0d1117', '#161b22', '#30363d', '#d29922'
out = []
def appear(t, hold_end=DUR - 0.9, fade=0.25):
    """SMIL: hidden until t, visible until hold_end, hidden to the end of the loop."""
    a, b, c, d = t / DUR, (t + fade) / DUR, hold_end / DUR, (hold_end + 0.4) / DUR
    return (f'<animate attributeName="opacity" dur="{DUR}s" repeatCount="indefinite" '
            f'values="0;0;1;1;0;0" keyTimes="0;{a:.4f};{b:.4f};{c:.4f};{d:.4f};1"/>')
def text(x, y, spans, t=None, size=15.5, weight=400):
    body = ''.join(f'<tspan fill="{c}"{" font-weight=\"700\"" if b else ""}>{html.escape(s)}</tspan>' for s, c, b in spans)
    anim = appear(t) if t is not None else ''
    out.append(f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" xml:space="preserve">{body}{anim}</text>')
def window(x, y, w, h, title):
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="12" fill="{BG}" stroke="{LINE}" stroke-width="1.5"/>')
    out.append(f'<path d="M{x} {y+40} H{x+w}" stroke="{LINE}" stroke-width="1"/>')
    for i, c in enumerate(['#f85149', '#d29922', '#3fb950']):
        out.append(f'<circle cx="{x+22+i*18}" cy="{y+20}" r="5.5" fill="{c}" opacity="0.85"/>')
    out.append(f'<text x="{x+w/2}" y="{y+25}" font-size="13.5" fill="{DIM}" text-anchor="middle">{html.escape(title)}</text>')

W, H = 1200, 480
LX, RX, WW, WY, WH = 12, 652, 536, 12, 456
window(LX, WY, WW, WH, "Alice's machine · Claude Code session")
window(RX, WY, WW, WH, "Bob's machine · Claude Code session")

# Left: Alice's session
x, y, lh = LX + 22, WY + 74, 23
# typed prompt
prompt = 'Add a password confirmation field to signup'
out.append(f'<clipPath id="type"><rect x="{x}" y="{y-18}" height="26" width="{WW}">'
           f'<animate attributeName="width" dur="{DUR}s" repeatCount="indefinite" calcMode="linear" '
           f'values="0;0;{WW};{WW};0;0" keyTimes="0;{0.5/DUR:.4f};{2.3/DUR:.4f};{(DUR-0.9)/DUR:.4f};{(DUR-0.5)/DUR:.4f};1"/></rect></clipPath>')
out.append(f'<g clip-path="url(#type)">')
text(x, y, [('> ', ACC, True), (prompt, FG, True)])
out.append('</g>')
y += lh * 1.6
text(x, y, [('● ', ACC, False), ('Bash ', FG, True), ('in the background', DIM, False)], t=3.0)
y += lh
text(x, y, [("  harness-collab ask 'Adding password confirmation", DIM, False)], t=3.0)
y += lh
text(x, y, [("  to signup. Any rules or past bugs to know about?'", DIM, False)], t=3.0)
y += lh * 1.5
text(x, y, [('● ', ACC, False), ('Read ', FG, True), ('src/signup/form.tsx', FG, False), ('   keeps working', DIM, False)], t=4.4)
y += lh
text(x, y, [('● ', ACC, False), ('Read ', FG, True), ('src/signup/validate.ts', FG, False)], t=6.0)
y += lh * 1.2
# answer box
bh = lh * 5 + 20
out.append(f'<g><rect x="{x-8}" y="{y-2}" width="{WW-28}" height="{bh}" rx="8" fill="{PANEL}" stroke="{ACC}" stroke-opacity="0.55"/>{appear(10.4)}</g>')
y += lh + 2
text(x + 4, y, [("--- Answer from Bob's harness [9c41-07de] ---", ACC, False)], t=10.4)
for line in ['| The confirmation is checked on the server too,', '| not only in the form (notes/signup.md:14).',
             '| Compare the two values before hashing. A past', '| bug compared hashes (memory/signup-form.md:8).']:
    y += lh
    text(x + 4, y, [(line, FG, False)], t=10.4)
y += lh * 1.9
text(x, y, [('● ', ACC, False), ('Checked it against the code. It holds.', FG, False)], t=12.6)
y += lh
text(x, y, [('● ', ACC, False), ('Edit ', FG, True), ('src/signup/form.tsx', FG, False)], t=13.8)

# Right: Bob's session (static: he keeps working)
x, y = RX + 22, WY + 74
text(x, y, [('> ', ACC, True), ('Refactor the billing export', FG, True)])
y += lh * 1.6
text(x, y, [('● ', ACC, False), ('Edit ', FG, True), ('src/billing/export.ts', FG, False)])
y += lh
text(x, y, [('● ', ACC, False), ('Bash ', FG, True), ('npm test', FG, False)])
y += lh * 1.5
text(x, y, [('Bob keeps working. Nothing shows up in his session.', DIM, False)], size=14)
# responder panel
px, py, pw, ph = RX + 14, WY + 196, WW - 28, 246
out.append(f'<rect x="{px}" y="{py}" width="{pw}" height="{ph}" rx="8" fill="{PANEL}" stroke="{LINE}" stroke-dasharray="5 5"/>')
text(px + 14, py + 28, [('in the background · read-only responder', DIM, False)], size=13.5)
y = py + 66
text(px + 14, y, [('? ', WARN, True), ('question from Alice ', FG, False), ('[3f9a-22c1]', DIM, False)], t=5.4)
y += lh * 1.3
text(px + 14, y, [('● ', ACC, False), ('Grep ', FG, True), ('"confirm" in notes/ and memory/', FG, False)], t=6.3)
y += lh
text(px + 14, y, [('● ', ACC, False), ('Read ', FG, True), ('memory/signup-form.md', FG, False)], t=7.2)
y += lh
text(px + 14, y, [('● ', ACC, False), ('Read ', FG, True), ('notes/signup.md', FG, False)], t=7.9)
y += lh * 1.3
text(px + 14, y, [('✓ ', ACC, True), ('answer written, secrets filtered, sent', FG, False)], t=8.8)
y += lh * 1.6
text(px + 14, y, [('can only read · no edits, no commands, no web', DIM, False)], size=13.5)

# Link between the windows
ly = WY + 228
x1, x2 = LX + WW, RX
out.append(f'<path d="M{x1} {ly} H{x2}" stroke="{DIM}" stroke-width="2" stroke-dasharray="3 6" stroke-linecap="round"/>')
out.append(f'<text x="{(x1+x2)/2}" y="{ly-18}" font-size="14" fill="{DIM}" text-anchor="middle">direct</text>')
out.append(f'<text x="{(x1+x2)/2}" y="{ly+30}" font-size="14" fill="{DIM}" text-anchor="middle">encrypted</text>')
kt = [0, 4.0, 5.2, 8.9, 10.1, DUR]
out.append(f'<circle r="7" fill="{ACC}" cy="{ly}">'
           f'<animate attributeName="cx" dur="{DUR}s" repeatCount="indefinite" values="{x1};{x1};{x2};{x2};{x1};{x1}" keyTimes="{";".join(f"{k/DUR:.4f}" for k in kt)}"/>'
           f'<animate attributeName="opacity" dur="{DUR}s" repeatCount="indefinite" values="0;0;1;1;0;0;1;1;0;0" '
           f'keyTimes="0;{3.95/DUR:.4f};{4.0/DUR:.4f};{5.2/DUR:.4f};{5.3/DUR:.4f};{8.85/DUR:.4f};{8.9/DUR:.4f};{10.1/DUR:.4f};{10.2/DUR:.4f};1"/></circle>')

svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" font-family="{FONT}" role="img" '
       f'aria-label="Alice\'s agent asks the network in the background. On Bob\'s machine a read-only responder answers from his notes while Bob keeps working. The answer arrives in Alice\'s session with its sources.">\n'
       f'<title>harness-collab: one question, answered from a teammate\'s harness</title>\n' + '\n'.join(out) + '\n</svg>\n')
import sys
open(sys.argv[1] if len(sys.argv) > 1 else 'demo.svg', 'w').write(svg)
print(len(svg), 'bytes')
