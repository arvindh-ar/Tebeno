"""Build the judges' document for Rider Co-Pilot.

Run:  python docs/make_pdf.py      (needs: pip install reportlab)
Writes Rider-CoPilot-Judges.pdf to the repo root.

Text-first, with one exception: section 2 carries a drawn flowchart of the
answer pipeline, because the single decision the whole design rests on - local
matcher first, model only on a miss - is far clearer as a branch than as a
sentence. No screenshots. Every number in here was measured, not estimated.

NOTE: reportlab's built-in fonts carry no Tamil/Devanagari/Kannada glyphs -
they render as solid black boxes. Native-script examples are therefore named
and transliterated rather than typeset.
"""
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.lib import colors
from reportlab.platypus import (
    SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle,
    KeepTogether, PageBreak, Flowable,
)

import os
# Repo-relative, so this runs from a clone on any machine.
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "Rider-CoPilot-Judges.pdf")

INK = colors.HexColor("#111111")
MUTED = colors.HexColor("#555555")
RULE = colors.HexColor("#BBBBBB")
BAND = colors.HexColor("#F2F2F2")
ACCENT = colors.HexColor("#1A4D7A")

ss = getSampleStyleSheet()

title = ParagraphStyle("title", parent=ss["Title"], fontName="Helvetica-Bold",
                       fontSize=22, leading=26, textColor=INK, spaceAfter=2, alignment=0)
subtitle = ParagraphStyle("subtitle", parent=ss["Normal"], fontName="Helvetica",
                          fontSize=11.5, leading=15, textColor=MUTED, spaceAfter=12)
h1 = ParagraphStyle("h1", parent=ss["Heading1"], fontName="Helvetica-Bold",
                    fontSize=14, leading=17, textColor=ACCENT,
                    spaceBefore=16, spaceAfter=6)
h2 = ParagraphStyle("h2", parent=ss["Heading2"], fontName="Helvetica-Bold",
                    fontSize=11, leading=14, textColor=INK,
                    spaceBefore=11, spaceAfter=4)
body = ParagraphStyle("body", parent=ss["Normal"], fontName="Helvetica",
                      fontSize=9.8, leading=14.2, textColor=INK,
                      spaceAfter=7, alignment=4)
bullet = ParagraphStyle("bullet", parent=body, leftIndent=12, bulletIndent=2,
                        spaceAfter=4)
quote = ParagraphStyle("quote", parent=body, leftIndent=12, rightIndent=12,
                       fontName="Helvetica-Oblique", textColor=MUTED, spaceBefore=3)
mono = ParagraphStyle("mono", parent=ss["Normal"], fontName="Courier",
                      fontSize=8.6, leading=11.6, textColor=INK,
                      leftIndent=10, spaceAfter=7)
caption = ParagraphStyle("caption", parent=ss["Normal"], fontName="Helvetica-Oblique",
                         fontSize=8.4, leading=11, textColor=MUTED, spaceAfter=10)


cell_body = ParagraphStyle("cell_body", parent=ss["Normal"], fontName="Helvetica",
                           fontSize=8.8, leading=11.6, textColor=INK,
                           spaceAfter=0, alignment=0)
cell_head = ParagraphStyle("cell_head", parent=cell_body, fontName="Helvetica-Bold")
cell_right = ParagraphStyle("cell_right", parent=cell_body, alignment=2)


def P(t, s=body):
    return Paragraph(t, s)


def B(t):
    return Paragraph(t, bullet, bulletText="\u2022")


def table(rows, widths, header=True, align_right=()):
    # Cells must be Paragraphs, not bare strings: a bare string does not wrap,
    # so a long cell overruns its column and collides with the next one.
    body_rows = []
    for r, row in enumerate(rows):
        out = []
        for c, cell in enumerate(row):
            if isinstance(cell, str):
                if header and r == 0:
                    st = cell_head
                elif c in align_right:
                    st = cell_right
                else:
                    st = cell_body
                cell = Paragraph(cell, st)
            out.append(cell)
        body_rows.append(out)

    t = Table(body_rows, colWidths=widths, hAlign="LEFT",
              repeatRows=1 if header else 0)
    cmds = [
        ("TEXTCOLOR", (0, 0), (-1, -1), INK),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
        ("LEFTPADDING", (0, 0), (-1, -1), 6),
        ("RIGHTPADDING", (0, 0), (-1, -1), 6),
        ("LINEBELOW", (0, 0), (-1, -2), 0.3, RULE),
    ]
    if header:
        cmds += [
            ("BACKGROUND", (0, 0), (-1, 0), BAND),
            ("LINEBELOW", (0, 0), (-1, 0), 0.7, INK),
        ]
    for c in align_right:
        cmds.append(("ALIGN", (c, 0), (c, -1), "RIGHT"))
    t.setStyle(TableStyle(cmds))
    # Paragraph cells carry no spaceAfter, so without this the next paragraph
    # sits flush against the last row.
    t.spaceAfter = 9
    return t


class Flow(Flowable):
    """A top-to-bottom flowchart, drawn as vectors rather than an image.

    Vectors rather than a PNG so it stays sharp at any zoom and adds about a
    kilobyte instead of a hundred. There is no diagram library here on
    purpose: the shapes are five rectangles and a diamond, and a dependency
    that has to be installed before the judges' document can be rebuilt is a
    worse trade than forty lines of canvas calls.

    Rows run top to bottom. A row is one of:
        ("term",  [lines])            rounded - start or end
        ("proc",  [lines])            plain box - a step
        ("dec",   [lines])            diamond - a branch
        ("pair",  [left], [right])    two outcomes of the branch above it

    Row heights are derived from the line count, so adding a line to a box
    never silently overlaps the next row.
    """

    PAD = 3.0 * mm       # vertical padding inside a box
    LINE = 4.1 * mm      # line height inside a box
    GAP = 5.4 * mm       # vertical space between rows, where the arrows live

    def __init__(self, width, rows):
        Flowable.__init__(self)
        self.width = width
        self.rows = rows
        self.heights = [self._row_height(r) for r in rows]
        self._h = sum(self.heights) + self.GAP * (len(rows) - 1)

    def _row_height(self, row):
        kind = row[0]
        if kind == "pair":
            n = max(len(row[1]), len(row[2]))
        else:
            n = len(row[1])
        h = 2 * self.PAD + self.LINE * n
        if kind == "dec":
            h += 3.0 * mm      # a diamond needs room at its points
        return h

    def wrap(self, availWidth, availHeight):
        return (self.width, self._h)

    # --- primitives --------------------------------------------------------

    def _text(self, cx, ytop, h, lines, bold_first=False):
        c = self.canv
        c.setFillColor(INK)
        n = len(lines)
        block = self.LINE * n
        y = ytop - (h - block) / 2.0 - self.LINE * 0.72
        for i, ln in enumerate(lines):
            c.setFont("Helvetica-Bold" if (bold_first and i == 0) else "Helvetica", 7.9)
            c.drawCentredString(cx, y, ln)
            y -= self.LINE

    def _box(self, cx, ytop, w, h, lines, rounded=False, strong=False):
        c = self.canv
        x = cx - w / 2.0
        c.setStrokeColor(ACCENT if strong else RULE)
        c.setLineWidth(1.0 if strong else 0.7)
        c.setFillColor(BAND if strong else colors.white)
        if rounded:
            c.roundRect(x, ytop - h, w, h, 2.4 * mm, stroke=1, fill=1)
        else:
            c.rect(x, ytop - h, w, h, stroke=1, fill=1)
        self._text(cx, ytop, h, lines, bold_first=strong)

    def _diamond(self, cx, ytop, w, h, lines):
        c = self.canv
        c.setStrokeColor(ACCENT)
        c.setLineWidth(1.0)
        c.setFillColor(colors.white)
        pth = c.beginPath()
        pth.moveTo(cx, ytop)
        pth.lineTo(cx + w / 2.0, ytop - h / 2.0)
        pth.lineTo(cx, ytop - h)
        pth.lineTo(cx - w / 2.0, ytop - h / 2.0)
        pth.close()
        c.drawPath(pth, stroke=1, fill=1)
        self._text(cx, ytop, h, lines)

    def _arrowhead(self, x, y):
        c = self.canv
        c.setFillColor(MUTED)
        pth = c.beginPath()
        pth.moveTo(x, y)
        pth.lineTo(x - 1.3 * mm, y + 2.4 * mm)
        pth.lineTo(x + 1.3 * mm, y + 2.4 * mm)
        pth.close()
        c.drawPath(pth, stroke=0, fill=1)

    def _elbow(self, x0, y0, x1, y1, label=None):
        """Down, across, then down into an arrowhead at (x1, y1)."""
        c = self.canv
        c.setStrokeColor(MUTED)
        c.setLineWidth(0.7)
        ymid = (y0 + y1) / 2.0
        c.line(x0, y0, x0, ymid)
        c.line(x0, ymid, x1, ymid)
        c.line(x1, ymid, x1, y1)
        self._arrowhead(x1, y1)
        if label:
            c.setFont("Helvetica-Bold", 7.0)
            c.setFillColor(ACCENT)
            # Sit the label beside the horizontal run, on the side it leads to.
            off = 2.0 * mm if x1 > x0 else -2.0 * mm
            c.drawString(x1 + off if x1 < x0 else x1 - off - 16 * mm, ymid + 1.1 * mm, label)

    # --- layout ------------------------------------------------------------

    def draw(self):
        c = self.canv
        W_ = self.width
        cx = W_ / 2.0
        full = W_ * 0.74
        half = W_ * 0.455
        lx = cx - W_ * 0.255
        rx = cx + W_ * 0.255

        y = self._h
        prev = None          # (kind, bottom_y)
        for row, h in zip(self.rows, self.heights):
            kind = row[0]

            # --- the connector from the previous row into this one
            if prev is not None:
                pk, py = prev
                if kind == "pair":
                    self._elbow(cx, py, lx, y, row[3] if len(row) > 3 else None)
                    self._elbow(cx, py, rx, y, row[4] if len(row) > 4 else None)
                elif pk == "pair":
                    self._elbow(lx, py, cx, y)
                    self._elbow(rx, py, cx, y)
                else:
                    c.setStrokeColor(MUTED)
                    c.setLineWidth(0.7)
                    c.line(cx, py, cx, y)
                    self._arrowhead(cx, y)

            # --- the row itself
            if kind == "pair":
                self._box(lx, y, half, h, row[1])
                self._box(rx, y, half, h, row[2])
            elif kind == "dec":
                self._diamond(cx, y, full, h, row[1])
            elif kind == "term":
                self._box(cx, y, full, h, row[1], rounded=True, strong=True)
            else:
                self._box(cx, y, full, h, row[1])

            prev = (kind, y - h)
            y -= h + self.GAP


def footer(canvas, doc):
    canvas.saveState()
    canvas.setFont("Helvetica", 7.6)
    canvas.setFillColor(MUTED)
    canvas.drawString(20 * mm, 12 * mm, "Rider Co-Pilot  -  voice-first navigation for Indian two-wheeler gig riders")
    canvas.drawRightString(A4[0] - 20 * mm, 12 * mm, "Page %d" % doc.page)
    canvas.setStrokeColor(RULE)
    canvas.setLineWidth(0.3)
    canvas.line(20 * mm, 15 * mm, A4[0] - 20 * mm, 15 * mm)
    canvas.restoreState()


S = []
W = A4[0] - 40 * mm

# ---------------------------------------------------------------- cover
S.append(P("Rider Co-Pilot", title))
S.append(P("Voice-first navigation for Indian two-wheeler gig riders. "
           "Ask a question through a helmet headset, hear an answer under fifteen words, "
           "never look at the phone.", subtitle))

S.append(P(
    "A Rapido, Uber Moto or Ola Bike rider glances at their phone to check the next turn, the ETA, "
    "or how far the drop is from home. Each glance happens at 40-60 km/h in Chennai traffic. "
    "This replaces the glance with a question and a spoken answer.", body))

S.append(P(
    "This document is written for judges and is deliberately text-only. Every number in it was measured "
    "on the running system, and the measurements that went against us are reported alongside the ones "
    "that did not. Where the system departs from its own specification, the reason is given and the "
    "evidence is shown.", body))

S.append(Spacer(1, 4))
S.append(table([
    ["Status", "Working end to end; runs with or without an API key"],
    ["Start command", "docker compose up --build   ->   http://localhost:5173"],
    ["Stack", "Node + Express backend, React + Vite frontend, OpenStreetMap, Gemini"],
    ["Automated tests", "53 intent cases + 22 native-script checks, 14 end-to-end, 71 conversation-flow"],
    ["Measured answer latency", "4-110 ms for the large majority of questions"],
], [34 * mm, W - 34 * mm], header=False))

# ---------------------------------------------------------------- problem
S.append(P("1. Problem definition", h1))
S.append(P(
    "Gig riders are paid per trip, so time pressure is constant. Navigation is on a phone mounted at "
    "waist height or wedged in a pocket. The information a rider actually needs in motion is small and "
    "repetitive: which way is the next turn, how far to the drop, how long, what will this pay, and - "
    "for Chennai specifically - whether to take a flyover or stay on the service road, because several "
    "Chennai flyovers bar two-wheelers outright.", body))
S.append(P(
    "None of that needs a screen. All of it currently costs a glance. The design target is therefore not "
    "\"a better map\" but \"no reason to look at the map\".", body))

S.append(P("The glance is already known to be unsafe, by everyone", h2))
S.append(P(
    "India's first national study of distracted driving (SaveLife Foundation with TNS India, 2017; 1,749 "
    "drivers surveyed across eight cities including Chennai) asked respondents how they felt as "
    "passengers. 96% said they felt extremely unsafe if their driver was talking on the phone - and "
    "86% felt extremely unsafe even when the driver was only using a navigation system for "
    "directions. Checking the map is not perceived as the safe alternative to taking a call. It is "
    "perceived as very nearly as dangerous.", body))
S.append(P(
    "Two further findings from the same study shape the design more than the headline number does. "
    "94% of respondents believe using a phone while driving is dangerous, and 20% have already had a "
    "near-miss or a crash because of it - so this is not a problem of awareness, and telling riders to "
    "stop looking is advice they have already heard and already agree with. And 43% said they would "
    "say nothing to a driver even when they felt unsafe, which means the passenger pressure that "
    "might otherwise correct the behaviour mostly does not arrive.", body))
S.append(P(
    "A rider who knows the glance is dangerous, has possibly already crashed because of it, and will "
    "not be challenged by the person sitting behind them, will keep glancing for as long as the answer "
    "is only available on screen. That is the argument for removing the reason to look rather than "
    "adding another warning against looking.", body))
S.append(P(
    "Two caveats on that evidence, stated rather than buried. The study surveyed drivers across all "
    "vehicle types - two-wheeler, four-wheeler, auto-rickshaw, truck and bus - reporting how they feel "
    "when they are the passenger; it is not a survey of bike-taxi pillion passengers specifically. And "
    "it was published in 2017, before app-based bike taxis reached their current scale. The direction "
    "is well evidenced; the exact figure should not be quoted as describing this market today.", body))

S.append(P("What the rider can ask", h2))
S.append(table([
    ["Question", "Answer the rider hears"],
    ["What is my next turn?", "Next turn: Turn left onto Raghaviah Road in 340 meters"],
    ["Should I take the flyover?", "Flyover: Stay at road level, no flyover in 340 meters"],
    ["How far?", "Trip: 6.5 kilometers to the drop"],
    ["How long more?", "Trip: 14 minutes to the drop"],
    ["What is my fare?", "Trip: 86 rupees, 1.2x surge"],
    ["How far is this from home?", "Distance home: 3.1 kilometers by road from the drop"],
    ["What time is it? / When will I reach?", "Time: 7:27 pm, reaching by 7:35 pm"],
    ["Say again", "Repeats the last answer, exactly"],
], [58 * mm, W - 58 * mm]))
S.append(P("Every answer opens with a two-to-three word echo ending in a colon, and is capped at fifteen "
           "words. The echo is deliberate: it confirms what was understood without costing a separate "
           "confirmation turn, which at 50 km/h is time the rider does not have.", caption))

# ---------------------------------------------------------------- architecture
S.append(P("2. System design", h1))
S.append(P(
    "The rider presses a handlebar button or taps the screen. A chime plays after the Bluetooth audio "
    "switch settles - before that, the microphone is not live yet and the first word is lost. The clip is "
    "transcribed, the transcript is matched to one of six tools, the backend executes that tool, and a "
    "template builds the spoken reply.", body))
S.append(P(
    "The single most important design decision is what happens between the transcript and the tool.", body))

S.append(Spacer(1, 3))
S.append(Flow(W, [
    ("term", ["Rider presses the handlebar button, or taps the screen"]),
    ("proc", ["Chime - played AFTER the Bluetooth audio switch settles,",
              "because before that the microphone is not live yet"]),
    ("dec",  ["Is a Gemini API key present?"]),
    ("pair", ["Yes: record one clip,",
              "then upload it for",
              "transcription"],
             ["No: the browser listens",
              "live and transcribes;",
              "no key needed"],
             "yes", "no"),
    ("proc", ["Transcript",
              "The engine is chosen BEFORE the microphone opens, so there",
              "is exactly one listening window either way"]),
    ("dec",  ["Did the on-device matcher recognise the phrasing?"]),
    ("pair", ["Yes - the large majority.",
              "Run the tool directly.",
              "No network call at all"],
             ["No. Read the question",
              "back to confirm, then let",
              "the model choose a tool"],
             "4-110 ms", "~3 s"),
    ("proc", ["Backend executes the tool",
              "OSRM, Nominatim and Overpass, behind one 1-req/s queue",
              "and a permanent disk cache"]),
    ("proc", ["A template writes the words - never the model -",
              "and caps the reply at fifteen"]),
    ("term", ["Spoken into the helmet. A safety alert interrupts it",
              "mid-sentence, within 500 ms"]),
]))
S.append(P(
    "The two branches are the whole argument. The left-hand path at each split is the one almost every "
    "question takes, and it is the one that costs nothing: no key, no network, no model. The right-hand "
    "path is the fallback that makes the system honest when the phrasing is unfamiliar or the key is "
    "absent - slower, and visibly so, but never a wrong answer delivered confidently.", caption))

S.append(P("Local matching as the primary path", h2))
S.append(P(
    "A transcript is first matched on the device against a table of known phrasings, using exact match, "
    "whole-phrase fuzzy match, a phonetic fold, and unordered keyword groups. This costs no network call "
    "and resolves in microseconds. Only a transcript it cannot score confidently is escalated to the "
    "language model.", body))
S.append(P(
    "This was not a performance tweak added at the end. It is the reason the latency target is reachable "
    "at all, and the measurements in section 3 are why.", body))

S.append(P("The six tools", h2))
S.append(table([
    ["Tool", "Answers"],
    ["get_next_maneuver_details", "The next turn, or whether to take the flyover (an aspect argument)"],
    ["get_route_alternatives", "A faster route, offered as a yes/no because it changes state"],
    ["get_trip_metadata", "Distance, ETA, traffic, fare, ride status"],
    ["compare_destination_to_home", "Road distance from the drop to the rider's saved home"],
    ["get_local_time", "Clock time, and arrival time on request"],
    ["repeat_last_utterance", "Repeats, and can never overwrite what it repeats"],
], [56 * mm, W - 56 * mm]))
S.append(P(
    "The model never writes the rider's answer. It only chooses a tool. The backend executes it and a "
    "template produces the words. A model that composes spoken navigation instructions can invent a road "
    "name; a template cannot.", body))

S.append(P("Data sources", h2))
S.append(P(
    "Routing, geocoding and road tags come from OpenStreetMap services: OSRM for routes and turn-by-turn "
    "steps, Nominatim for addresses, and Overpass for the bridge and layer tags that answer the flyover "
    "question. All three sit behind one global one-request-per-second queue with a permanent disk cache, "
    "which respects their usage policies and means a repeated demo does not re-fetch anything.", body))
S.append(P(
    "Free OSRM has no traffic layer and no elevation layer. Traffic, surge and fare are therefore scripted "
    "for the demo scenario and labelled as such in the code, rather than presented as live data.", body))

S.append(PageBreak())

# ---------------------------------------------------------------- latency
S.append(P("3. Measured performance", h1))
S.append(P(
    "The specification sets a median of 2.5 seconds and a 95th percentile of 4 seconds from the end of "
    "speech to the start of the spoken answer. The following were measured on the running system.", body))

S.append(P("Latency breakdown", h2))
S.append(table([
    ["Path", "Measured", "Share of questions"],
    ["Local matcher to tool, no model call", "4-110 ms", "the large majority"],
    ["Highway Mode buttons, no speech, no model", "4-10 ms", "three fixed questions, at speed"],
    ["Gemini tool routing (the escalation path)", "2,477-3,180 ms median", "the exception"],
    ["Gemini speech-to-text", "3,275-4,092 ms", "every spoken question"],
], [74 * mm, 38 * mm, W - 112 * mm]))

S.append(P("The measurement that changed the design", h2))
S.append(P(
    "A latency probe was built to find out where the model time was going. It compared a bare call with no "
    "tools and no prompt against the full production path with six tool declarations and the router prompt.", body))
S.append(mono_block := Paragraph(
    "bare call, no tools, no prompt .......... 2,774 ms / 3,180 ms<br/>"
    "with 6 tool declarations ................ 2,939 ms / 2,556 ms<br/>"
    "full router prompt (production path) .... 2,622 ms / 2,477 ms", mono))
S.append(P(
    "The production path was faster than the bare call in both rounds. That ordering is impossible if the "
    "application layer contributed anything measurable, so all three columns are one number plus noise. "
    "The conclusion is unwelcome but clear: the roughly three seconds is the network round trip, and there "
    "is nothing left to optimise in our code. Shrinking the prompt or trimming tool schemas would buy "
    "approximately zero.", body))
S.append(P(
    "This is precisely why the local matcher exists. It is the only lever that moves the number, because it "
    "removes the round trip entirely rather than shortening it.", body))

S.append(P("Tail latency", h2))
S.append(P("Six production-path samples across two rounds:", body))
S.append(Paragraph("2,471 &nbsp; 2,477 &nbsp; 2,526 &nbsp; 2,622 &nbsp; 3,474 &nbsp; <b>11,381 ms</b>", mono))
S.append(P(
    "One call in six took 11.4 seconds. It was an ordinary routing call - no retry, nothing unusual in the "
    "request. A 4-second 95th percentile does not survive that, and a rider waiting eleven seconds has "
    "already passed the turn. Medians concealed it completely.", body))
S.append(P(
    "Two things followed. The client now enforces a hard deadline on both model-backed calls - six seconds "
    "for speech-to-text, five for intent - after which it abandons the call and falls back, rather than "
    "leaving the rider waiting on a straggler. And any re-measurement must report the 95th percentile over "
    "twenty samples, not a median over three.", body))

S.append(P("Speech-to-text: current position", h2))
S.append(P(
    "Gemini transcription measured 3.3 to 4.0 seconds from this network, which alone exceeds the median "
    "target before any routing happens. The specification's own decision rule says Gemini stays primary "
    "only if it at least matches the browser's speech API. On this evidence it does not, on latency. The "
    "measurement was taken far from Google's Indian edge and must be repeated on the demo network before "
    "that call is final - but it should be reported, not buried, and the fallback path is built and tested "
    "either way.", body))

S.append(PageBreak())

# ---------------------------------------------------------------- language
S.append(P("4. Language handling", h1))
S.append(P(
    "Chennai riders do not speak textbook English or textbook Tamil. They code-mix inside a single "
    "sentence - an English road name inside a Tamil question. Any system that handles only clean English "
    "is solving a problem these riders do not have.", body))

S.append(P("Four language mixes, one phrase table", h2))
S.append(P(
    "The matcher holds phrasings in English, Tanglish, Hinglish and Kanglish, plus the native scripts. "
    "Normalisation folds the doubled vowels that romanisation produces inconsistently, and a phonetic key "
    "folds the consonant substitutions a noisy helmet microphone and an Indian-accented transcript "
    "actually produce.", body))

S.append(P("Three failures found by testing against transcriber output", h2))
S.append(P(
    "<b>Spelling drift.</b> A clip of a rider saying the Tanglish for \"how much further\" was transcribed "
    "as a different spelling from the one in the phrase table - a different first word, and a dental "
    "consonant written with an h that the table spelled without. It scored 0.688 against a 0.72 threshold "
    "and missed, despite the written phrase passing every test. The Tamil word for distance romanises "
    "three different ways and the model picks freely. Fixed by folding those consonants together and "
    "adding a phonetic fuzzy stage, rather than by lowering the threshold.", body))
S.append(P(
    "<b>Combining marks.</b> Text normalisation stripped Unicode combining marks. Indic scripts build "
    "words from a base letter plus vowel signs and viramas, which are marks, not letters - so Tamil words "
    "were shattered into meaningless fragments. No native-script word could ever have matched anything. "
    "One character in one regular expression.", body))
S.append(P(
    "<b>Native script was never in the question table.</b> Cancel and confirm words had been added in "
    "native script, but not the questions - the common case. Spoken Tamil is transcribed into Tamil "
    "script, which matched nothing locally, so it escalated to the model, which routed \"how much further\" "
    "to the repeat-last-answer tool and replied \"Nothing to repeat yet\". One wrong guess then counted as "
    "a failure, and two failures triggered the give-up behaviour. Native-script questions now resolve "
    "locally in microseconds instead.", body))
S.append(P(
    "The general lesson, now written into the test harness: a phrase table tested against hand-written "
    "strings is testing the wrong input. The last cases in the suite are verbatim transcriber output, and "
    "one of them caught a real miss that no hand-written case did.", body))

S.append(P("Confirmation in the rider's own language", h2))
S.append(P(
    "When the app reads a question back for confirmation, it accepts agreement in English, Tamil, Hindi "
    "and Kannada, both romanised and in native script - and it reads the question back using a voice that "
    "can pronounce it. Code-mixed sentences are split into runs and each run is spoken by an appropriate "
    "voice, because handing Tamil script to an English voice produces silence, and handing an English road "
    "name to a Tamil voice mangles it.", body))
S.append(P(
    "Deciding whether a reply meant yes started as a word list and could not stay one. Riders agree with "
    "aama, seri, haan, theek hai, houdu, correct; they refuse with illa, nahi, alla, adhu illa - across "
    "five languages and whatever spelling the transcriber chose that day. No list covers it, and a list "
    "long enough to try begins swallowing real questions. The list is now only a fast offline path for the "
    "common words; anything it cannot decide is classified by the model, which returns yes, no, or "
    "explicitly unclear.", body))
S.append(P(
    "The third outcome is the one that matters. Asked to classify \"innum evlo dooram\" - a real question, "
    "not an answer - and \"hmm maybe\", the model returns unclear for both, and the app re-prompts rather "
    "than acting. A reply that is neither yes nor no is never allowed to become consent, because a "
    "state-changing action carried out on a guessed yes is precisely the failure confirmation exists to "
    "prevent. It costs 2.5 to 3.6 seconds when it runs, which is why it runs only when the word list has "
    "already failed.", body))
S.append(P(
    "If the device has no voice for a script, it asks a question it can pronounce rather than emitting a "
    "half sentence. Hearing \"Did you say Anna Salai?\" when the rider said \"Anna Salai\" plus three Tamil "
    "words invites them to confirm a question they did not ask.", body))

S.append(PageBreak())

# ---------------------------------------------------------------- safety
S.append(P("5. Safety behaviours", h1))
S.append(P(
    "These are the behaviours that matter at 50 km/h, and each one exists because the obvious alternative "
    "is dangerous.", body))

S.append(P("Two failures, then an unprompted answer", h2))
S.append(P(
    "After two consecutive failures to understand, the app stops asking the rider to repeat and speaks the "
    "next turn unprompted, with no tap required. A rider stuck in a \"say that again?\" loop while moving is "
    "the exact failure mode this product exists to prevent.", body))
S.append(P(
    "Choosing the next turn is a guess - by definition, since the question was not understood - but not an "
    "arbitrary one. It is the question riders ask most: the next turn comes up at every junction, while "
    "fare, ETA and distance-from-home are asked once or twice in an entire trip.", body))
S.append(P(
    "More importantly, the cost of guessing wrong is lopsided. Every other answer keeps. The fare, the ETA, "
    "the clock and the distance home are all still true in thirty seconds and still true once the rider has "
    "stopped. A turn expires in metres. Guess \"turn\" when the rider wanted the fare and they lose three "
    "seconds of audio and ask again at the next light; guess \"fare\", or say nothing at all, when they "
    "wanted the turn and they miss it, then make a late lane change to recover - which is the specific "
    "dangerous act this product exists to remove. Faced with an asymmetry that large, the default should "
    "sit on the side where being wrong is cheap.", body))
S.append(P(
    "It is also the only one of the six answers that is useful unasked. An unprompted fare is noise; an "
    "unprompted turn instruction is what any turn-by-turn navigator would have said anyway. So the fallback "
    "degrades the app to an ordinary navigator rather than to a broken assistant. The reply is prefixed "
    "\"Didn’t catch that\" so it cannot be mistaken for an answer to the question actually asked, and "
    "the failure counter resets, so asking again immediately costs nothing.", body))
S.append(P(
    "The honest limit: if the rider did ask about the fare, this is a non-sequitur and the app cannot tell. "
    "Trip context already holds the last six exchanges, so a fallback that leans on the topic under "
    "discussion is the obvious next step. It is listed as an open improvement rather than claimed as built.",
    caption))

S.append(P("Dismissals and escape paths", h2))
S.append(P(
    "Two infinite loops were found and fixed. Saying \"never mind\" produced a readback of \"never mind\", "
    "and every phrase a rider would naturally use to escape was itself dismissed - there was no way out by "
    "speaking. Separately, a plain \"no\" reopened the microphone unconditionally, forever. Neither counted "
    "as a failure, so the two-strikes rule never fired. Dismissals are now recognised in all four "
    "languages including native script, and after two the app says \"Okay. Tap when you need me\" and goes "
    "quiet.", body))

S.append(P("Highway Mode", h2))
S.append(P(
    "Above 70 km/h three large buttons appear - <b>Next Turn?</b>, <b>Flyover / Under?</b> and <b>Repeat "
    "Last</b> - each calling its tool directly with no transcription and no model call, in four to ten "
    "milliseconds. The mode exits below 60 km/h, deliberately asymmetric so that stop-start traffic "
    "cannot make the interface flicker, which would be a hazard of its own.", body))
S.append(P(
    "Speech is <b>not</b> disabled at speed, and this is a deliberate departure from FR-04, which says it "
    "should be. The original reasoning was that a failed recognition at 70 km/h is itself a hazard. That "
    "is true, and it is outweighed: switching voice off removes the only hands-free route to an answer at "
    "exactly the moment when looking down at a phone is most dangerous. A recognition that fails costs a "
    "few seconds and a repeat. A glance at 70 km/h is the specific act this product exists to remove.", body))
S.append(P(
    "So the buttons are an addition rather than a replacement. They remain the fastest and most reliable "
    "way to ask the three questions that matter most at speed, and they are what a rider should reach "
    "for; the voice path stays available alongside them and behaves identically in both modes. Neither "
    "voice pipeline contains a test of the current mode - the speed only changes what is on the screen, "
    "never what the rider is allowed to say.", caption))

S.append(P("Alert interruption", h2))
S.append(P(
    "A safety alert interrupts an answer already in progress and plays within 500 milliseconds. Speech "
    "synthesis queues by default, which would make an alert wait for the sentence it is meant to "
    "pre-empt, so every utterance cancels what is playing first.", body))
S.append(P(
    "To be unambiguous about what this prototype does and does not do: <b>there is no hazard detection.</b> "
    "Nothing watches the road, the route or the rider's speed and decides to warn them. The four alerts - "
    "speed breaker, sharp turn, accident-prone stretch, police check - are fired by four buttons in the "
    "demo panel, and that is their only trigger in the running system.", body))
S.append(P(
    "What is being demonstrated is therefore the interrupt path, not the detection: that an alert raised at "
    "an arbitrary moment reliably cuts off whatever is being spoken, within the deadline, and that the "
    "interrupted answer is correctly recorded as interrupted rather than as delivered. Real triggers would "
    "come from road attributes and crowd-sourced incident data; wiring them in does not change the "
    "behaviour measured here, which is the part that had to be got right first.", caption))

S.append(P("Correctness of spoken instructions", h2))
S.append(P(
    "Three bugs in this class were found and fixed. The fifteen-word cap could sever a number from its "
    "unit, producing \"in 340.\" - which tells a rider 340 of nothing. Near the drop the app said \"Arrive "
    "at destination in 0 meters\", which is not a short distance but a broken sentence. And a U-turn "
    "rendered as \"Continue uturn onto Dr MGR Salai\", spoken aloud. Each was a confidently wrong "
    "instruction, which is more dangerous than silence.", body))
S.append(P(
    "The same principle drove a change to the model's instructions. The router prompt said \"always call "
    "exactly one tool\", and it obeyed: \"my bike is making a strange noise\" and \"what is the capital of "
    "France\" both came back as turn instructions and were spoken to the rider. It also made the "
    "low-confidence path unreachable, because a model forbidden to decline can never decline. The model "
    "may now return no tool, and that is treated as low confidence.", body))

# ---------------------------------------------------------------- resilience
S.append(P("6. Resilience and failure recovery", h1))
S.append(P(
    "The public Overpass servers were unreachable throughout early development, and a cold query cost "
    "twelve seconds. Three mitigations were built: a hard 2.5-second budget per flyover question, a "
    "circuit breaker with a boot-time probe so reachability is decided at startup rather than on the "
    "rider's first question, and scripted real Chennai flyovers as the fallback.", body))
S.append(P(
    "\"Overpass is unreliable\" was then accepted as an environmental fact for weeks. It was wrong. "
    "Re-measuring against real Chennai coordinates found that the three configured mirrors were dead but "
    "Overpass itself was fine:", body))
S.append(table([
    ["Mirror", "Result"],
    ["overpass.openstreetmap.fr", "200, about 0.9 s, full global data - now the default"],
    ["overpass-api.de", "502 on POST, 406 on GET"],
    ["overpass.kumi.systems", "no response"],
    ["overpass.private.coffee", "no response"],
    ["overpass.osm.ch", "200 with zero elements - a Swiss regional instance"],
], [58 * mm, W - 58 * mm]))
S.append(P(
    "Switching the default turned the boot probe from unreachable to reachable in 936 milliseconds, and "
    "flyover answers now come from live OpenStreetMap bridge and layer tags. The Swiss mirror is excluded "
    "deliberately: it returns success with an empty result for anywhere outside Switzerland, which the code "
    "would read as \"there is no flyover here\" - a confident wrong answer spoken to a rider, rather than a "
    "failure that falls back safely. A service that fails loudly is safer than one that succeeds emptily.", body))
S.append(P(
    "Three of the six mirrors returned HTTP 200. Only one returned usable Chennai data. Checking status "
    "codes was not enough, and the resilience layers above remain in place because a public mirror can go "
    "down at any time.", body))

S.append(PageBreak())

# ---------------------------------------------------------------- running
S.append(P("7. Operation without credentials", h1))
S.append(P(
    "The app starts and the main screen works with no API key and no configuration file. This is not a "
    "degraded demo mode bolted on; the architecture already answers most questions without a model.", body))
S.append(Paragraph("docker compose up --build", mono))
S.append(P("Then open http://localhost:5173.", body))

S.append(P("The two features that require a key", h2))
S.append(table([
    ["Feature", "Without a key"],
    ["Gemini speech-to-text",
     "The browser's speech API transcribes instead. Expected to be weaker on "
     "Chennai place names and code-mixed speech - see the note below, which "
     "separates what was measured from what is inferred."],
    ["Model escalation",
     "Phrasings outside the offline list are not understood. The 53 known "
     "phrasings, across four language mixes and native script, all still work."],
], [40 * mm, W - 40 * mm]))
S.append(P("Measured results and stated expectations", h2))
S.append(P(
    "The Gemini half is measured. Transcribing a spoken clip with the route's place names supplied as "
    "custom vocabulary returned \"Nungambakkam\" and \"Velachery\" spelled correctly - precisely the words a "
    "general transcriber mangles. The same run also produced the Tanglish miss documented in section 4, so "
    "these clips are not a flattering sample.", body))
S.append(P(
    "The browser half is <b>not</b> measured, and the comparison in the table above is an expectation "
    "rather than a result. It rests on an interface fact, not a hunch: the Web Speech API exposes no "
    "custom-vocabulary parameter at all, so the route's place names cannot be supplied to it by any means. "
    "A transcriber that has not been told the word \"Nungambakkam\" is likely to do worse with it than one "
    "that has.", body))
S.append(P(
    "It is left unmeasured because it cannot be measured the way the Gemini side was. The Web Speech API "
    "recognises live microphone input and cannot be handed a stored file - the same limitation that forces "
    "the wrong-language retry to listen again rather than re-read the clip. A fair comparison needs the "
    "existing clips played into the microphone input of a real browser and scored by hand against the "
    "Gemini transcripts of the same audio. That is a measurement worth doing, and until it is done the "
    "claim is labelled as expectation.", caption))
S.append(P(
    "Everything else is unaffected: all six tools, routing, live flyover lookups, the map, Highway Mode, "
    "alerts, saved places and telemetry. Verified keyless: the server boots, reports the key as not set, "
    "all six tools answer, routing returns real data, transcription returns a clean fallback response "
    "rather than an error, and the end-to-end suite passes fourteen of fourteen.", body))

S.append(P("How degraded operation is surfaced", h2))
S.append(P(
    "A startup log line stating the key is optional; a banner on the main screen naming what still works; "
    "an in-context message at the moment something is actually degraded, giving the specific reason; an "
    "engine badge on each transcript showing whether Gemini or the browser produced it; and the telemetry "
    "tab. The message is shown, never spoken - a rider at speed does not need to hear about configuration.", body))
S.append(P(
    "One blocker was found while verifying this. The start script used Node's env-file flag, which fails "
    "hard when the file is missing - and that file is correctly excluded from version control, so a fresh "
    "clone had none. The app would not have started at all for anyone cloning the repository. "
    "Configuration loading now tolerates a missing file.", body))

# ---------------------------------------------------------------- testing
S.append(P("8. Test coverage", h1))
S.append(table([
    ["Suite", "Covers", "Result"],
    ["testMatcher", "Intent accuracy across four language mixes, native-script "
                    "cancel and confirm, script detection", "53/53 + 22"],
    ["testEndToEnd", "Every demo query through matcher, backend and reply; "
                     "asserts the echo and the fifteen-word cap", "14/14"],
    ["testReadback", "The confirmation flow through the real state machine, "
                     "including mixed-language readback, the three confirmation "
                     "modes and dismissal loops", "71/71"],
    ["latencyProbe", "Where model latency goes; reports the tail", "diagnostic"],
], [30 * mm, W - 58 * mm, 28 * mm]))
S.append(P(
    "The suites are written to fail honestly. One check was found that could not fail - it incremented an "
    "undeclared variable and its result never reached the exit code - so a regression would have printed a "
    "failure and still exited successfully. It was fixed and then proved by deliberately breaking a case "
    "and confirming the suite reported it and exited non-zero. A test that cannot fail is not a test.", body))
S.append(P(
    "A separate written protocol covers roughly sixty spoken cases that cannot be automated: code-mixed "
    "phrases, helmet-on accuracy at three speeds, Bluetooth audio switching, pillion speech not "
    "triggering the microphone, and the fallback rehearsals to run before any live demo.", body))

# ---------------------------------------------------------------- privacy
S.append(P("9. Privacy and data handling", h1))
S.append(P(
    "The API key exists in exactly one file on the server and is read in exactly one module. Verified by "
    "inspection of the built frontend bundle: no key, no model endpoint, no coordinates.", body))
S.append(B("Audio is recorded only inside a push-to-talk window, never continuously, so pillion "
           "conversation is not captured. Clips are deleted after transcription."))
S.append(B("Home coordinates stay on the device, are stripped before anything reaches the model, and are "
           "never logged. Only the computed distance is ever spoken."))
S.append(B("Trip context lives in memory, is never logged, and is cleared when the trip ends."))
S.append(B("On the model provider's free tier, submitted audio may be used to improve their products. "
           "This must be named in the rider consent form, or billing switched, before any field test."))

# ---------------------------------------------------------------- limits
S.append(P("10. Scope and limitations", h1))
S.append(P(
    "Stating the limits is more useful to a judge than overselling the strengths.", body))
S.append(B("<b>Position is simulated.</b> The rider's position is played back along a real route at a "
           "slider-controlled speed. Real GPS is not used, so the demo is deterministic and rehearsable "
           "on a laptop, but it has not been driven."))
S.append(B("<b>Traffic, surge and fare are scripted.</b> Free OSRM has no traffic or elevation layer. "
           "These values are realistic for the route and labelled as scripted in the code."))
S.append(B("<b>Model latency is unresolved, not solved.</b> Roughly three seconds is a network floor "
           "measured far from the provider's Indian edge. The architecture routes around it for most "
           "questions and enforces deadlines for the rest, but the escalation path is slow and the "
           "measurement must be repeated on an Indian network."))
S.append(B("<b>Romanised code-mixed speech is read back with English pronunciation.</b> Detecting "
           "romanised Tamil written in Latin letters is a materially harder problem than detecting a "
           "Unicode script range, and has not been attempted."))
S.append(B("<b>The phrase table is hand-built.</b> It covers the phrasings that could be verified, not "
           "the language. Real riders will say things that are not in it. The test harness is the place "
           "to add them, and its pass rate is the accuracy metric."))
S.append(B("<b>Network is required.</b> Routing, geocoding and map tiles are live services. The app "
           "degrades gracefully without an API key; it does not fully degrade without a connection, "
           "because the disk cache starts empty on a fresh machine."))

S.append(P("Summary", h1))
S.append(P(
    "The engineering claim being made here is narrow and testable: for the questions a gig rider actually "
    "asks, in the languages they actually ask them, the answer arrives fast enough to be useful in motion, "
    "and when it cannot, the system says so rather than inventing one. The measurements behind that claim "
    "are in this document, including the ones that argue against the original design.", body))

doc = SimpleDocTemplate(
    OUT, pagesize=A4,
    leftMargin=20 * mm, rightMargin=20 * mm,
    topMargin=18 * mm, bottomMargin=20 * mm,
    title="Rider Co-Pilot - judges' document",
    author="Rider Co-Pilot",
    subject="Voice-first navigation for Indian two-wheeler gig riders",
)
doc.build(S, onFirstPage=footer, onLaterPages=footer)
print("written:", OUT)
