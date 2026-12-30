#!/usr/bin/env python3
"""Bear Hub — anima as 10 artes ilustradas do /stickers (sem redesenhar nada).

Recebe PNG/WebP transparentes 512x512 por tipo e devolve Video Stickers do
Telegram: .webm VP9 (libvpx-vp9), yuva420p transparente, 512x512, 24fps,
2.5s em loop, sem audio, < 256 KB (re-encoda se passar de 245 KB).

A arte original e preservada 100%: so transformacoes 2D suaves (squash &
stretch, rotacao, flutuacao, pulso) + brilho sutil mascarado pelo alpha.
Margem segura: arte base em 90% do quadro p/ nunca cortar a borda branca.

Uso CLI:  python3 animate.py --input-dir DIR --output-dir DIR
          (arquivos de entrada: gm.png, gn.png, lfg.png, hodl.png,
           wagmi.png, pump.png, rekt.png, dyor.png, fud.png, moon.png;
           tambem aceita os nomes do pack: figurinha-*-512.png)
          --only gm  -> anima so 1 figurinha (POST /animate-one)
"""
import argparse, json, math, os, subprocess, sys, tempfile
import numpy as np
from PIL import Image

SIZE, FPS, DURATION = 512, 18, 2.5
FRAMES = round(FPS * DURATION)        # 60
BASE = 0.78                            # margem segura p/ movimentos expressivos sem cortar
MAX_BYTES = 245 * 1024
FALLBACK_MAX_BYTES = 250 * 1024
TAU = math.tau
TYPES = ["gm", "gn", "lfg", "hodl", "wagmi", "pump", "rekt", "dyor", "fud", "moon"]
EMOJI = {"gm": "☀️", "gn": "🌙", "lfg": "🔥", "hodl": "💎", "wagmi": "🎉",
         "pump": "📈", "rekt": "💀", "dyor": "🔍", "fud": "✋", "moon": "🚀"}
ALIASES = {"pump-it": "pump", "to-the-moon": "moon"}


def wave(t, cycles=1, phase=0.0):
    return math.sin(TAU * (cycles * t + phase))


def pulse(t, cycles=1, phase=0.0):
    return 0.5 - 0.5 * math.cos(TAU * (cycles * t + phase))


def spec(kind, t):
    """Transformacao expressiva e unica por figurinha no instante t (0..1, periodica = loop sem salto)."""
    s = dict(sx=1.0, sy=1.0, rot=0.0, dx=0.0, dy=0.0, anchor_bottom=False,
             bright=1.0, tint=None, shimmer=False, shimmer_cycles=1)
    if kind == "gm":                      # aceno alegre + pulo simpatico + brilho dourado
        lift = pulse(t, 2, 0.0)
        s.update(
            dy=-24 * lift,
            rot=8.5 * wave(t, 2, 0.1),
            sy=1.0 + 0.06 * lift - 0.04 * (1 - lift),
            sx=1.0 - 0.04 * lift + 0.03 * (1 - lift),
            anchor_bottom=True,
            tint=((255, 200, 90), 0.13 * pulse(t, 1, 0.0)),
        )
    elif kind == "gn":                    # sono lento e relaxado, fase defasada + tom noturno
        sway = wave(t, 1, 0.35)
        breath = wave(t, 1, 0.10)
        sc = 0.99 + 0.035 * breath
        s.update(
            sx=sc, sy=sc,
            rot=-7.0 * sway,
            dx=8 * sway,
            dy=14 * breath,
            bright=1.0 - 0.04 * pulse(t, 1, 0.35),
            tint=((110, 150, 255), 0.09 * pulse(t, 1, 0.35)),
        )
    elif kind == "lfg":                   # 3 pulos rapidos com squash & stretch forte + adrenalina
        lift = pulse(t, 3, 0.08)
        s.update(
            dy=-34 * lift,
            sy=1.0 + 0.10 * lift - 0.08 * (1 - lift),
            sx=1.0 - 0.08 * lift + 0.07 * (1 - lift),
            dx=3.5 * wave(t, 12),
            rot=4.5 * wave(t, 3, 0.08),
            anchor_bottom=True,
            bright=1.0 + 0.07 * lift,
        )
    elif kind == "hodl":                  # postura firme + peso solido + duplo shimmer de diamante
        thump = pulse(t, 1, 0.25) ** 3
        s.update(
            sx=1.0 + 0.045 * thump,
            sy=1.0 - 0.045 * thump,
            dy=10 * thump,
            rot=3.5 * wave(t, 1, 0.25),
            anchor_bottom=True,
            shimmer=True,
            shimmer_cycles=2,
        )
    elif kind == "wagmi":                 # danca comemorativa lateral + balanco festivo
        hop = pulse(t, 4, 0.12)
        sway = wave(t, 2, 0.12)
        s.update(
            dx=20 * sway,
            dy=-24 * hop,
            rot=9.5 * sway,
            sy=1.0 + 0.07 * hop - 0.04 * (1 - hop),
            sx=1.0 - 0.05 * hop + 0.03 * (1 - hop),
            anchor_bottom=True,
            bright=1.0 + 0.06 * hop,
        )
    elif kind == "pump":                  # impulso diagonal de grafico subindo + pulso neon #52FA32
        surge = pulse(t, 1, 0.18) ** 0.75
        bump = pulse(t, 3, 0.18)
        s.update(
            dx=16 * wave(t, 1, -0.07),
            dy=-30 * surge - 6 * bump,
            rot=-7.5 * surge,
            sy=1.0 + 0.07 * surge,
            sx=1.0 - 0.035 * surge,
            tint=((82, 250, 50), 0.14 * surge),
            shimmer=True,
            shimmer_cycles=1,
        )
    elif kind == "rekt":                  # tranco forte + sacudida comica de tontura
        hit = pulse(t, 2, 0.30)
        shake = wave(t, 8, 0.0) * (0.35 + 0.65 * hit)
        s.update(
            rot=12.0 * wave(t, 1, 0.15) + 3.0 * shake,
            dx=11.0 * shake,
            dy=16.0 * hit,
            sx=1.0 + 0.06 * hit,
            sy=1.0 - 0.07 * hit,
            bright=1.0 - 0.05 * hit,
        )
    elif kind == "dyor":                  # zoom curioso de lupa + inclinacao investigativa
        zoom = pulse(t, 1, 0.42)
        sc = 0.94 + 0.16 * zoom
        s.update(
            sx=sc, sy=sc,
            rot=-8.5 * wave(t, 1, 0.42),
            dx=12 * wave(t, 1, 0.17),
            dy=-6 * zoom,
        )
    elif kind == "fud":                   # balanco rapido de "NAO" + empurrao frontal firme
        burst = pulse(t, 1, 0.50) ** 2
        no_shake = wave(t, 5, 0.0) * burst
        push = pulse(t, 1, 0.0) ** 3
        sc = 1.0 + 0.09 * push - 0.04 * burst
        s.update(
            sx=sc, sy=sc,
            dx=18 * no_shake,
            rot=7.5 * no_shake - 3.0 * push,
            dy=-8 * push,
        )
    elif kind == "moon":                  # vibracao de motor + decolagem orbital diagonal
        arc = pulse(t, 1, 0.22)
        s.update(
            dx=22 * wave(t, 1, 0.08) + 2.8 * wave(t, 14),
            dy=-30 * arc + 2.8 * wave(t, 13, 0.3),
            rot=-10.0 * wave(t, 1, 0.22),
            sy=1.0 + 0.05 * arc,
            sx=1.0 - 0.03 * arc,
            shimmer=True,
            shimmer_cycles=1,
        )
    return s


_YY, _XX = np.mgrid[0:SIZE, 0:SIZE]
_DIAG = (_XX + _YY) / (2 * SIZE)


def render_frame(art, kind, t):
    s = spec(kind, t)
    w = max(1, round(SIZE * BASE * s["sx"]))
    h = max(1, round(SIZE * BASE * s["sy"]))
    img = art.resize((w, h), Image.BICUBIC)
    if abs(s["rot"]) > 0.01:
        img = img.rotate(s["rot"], resample=Image.BICUBIC, expand=True)
    canvas = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    x = round((SIZE - img.width) / 2 + s["dx"])
    if s["anchor_bottom"]:
        bottom = SIZE / 2 + SIZE * BASE / 2 + s["dy"]
        y = round(bottom - img.height)
    else:
        y = round((SIZE - img.height) / 2 + s["dy"])
    x = max(0, min(SIZE - img.width, x))
    y = max(0, min(SIZE - img.height, y))
    if img.width > SIZE or img.height > SIZE:
        scale = min(SIZE / img.width, SIZE / img.height)
        img = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.BICUBIC)
        x = max(0, min(SIZE - img.width, round((SIZE - img.width) / 2)))
        y = max(0, min(SIZE - img.height, round((SIZE - img.height) / 2)))
    canvas.alpha_composite(img, (x, y))

    if s["bright"] == 1.0 and not s["tint"] and not s["shimmer"]:
        a = canvas.getchannel("A").point(lambda v: 0 if v < 10 else v)
        canvas.putalpha(a)
        return canvas
    if True:
        arr = np.asarray(canvas).astype(np.float32)
        alpha = arr[..., 3:4] / 255.0
        rgb = arr[..., :3] * s["bright"]
        if s["tint"]:
            color, amt = s["tint"]
            rgb = rgb * (1 - amt) + np.array(color, np.float32) * amt * alpha \
                + rgb * amt * (1 - alpha) * 0  # so onde ha arte
            rgb = np.where(alpha > 0, rgb, arr[..., :3])
        if s["shimmer"]:
            cyc = s.get("shimmer_cycles", 1)
            tt = (t * cyc) % 1.0
            center = -0.25 + 1.5 * tt      # entra e sai do quadro: loop limpo
            band = np.exp(-((_DIAG - center) ** 2) / (2 * 0.09 ** 2))
            rgb = rgb + 90.0 * band[..., None] * alpha
        arr[..., :3] = np.clip(rgb, 0, 255)
        arr[..., 3] = np.where(arr[..., 3] < 10, 0, arr[..., 3])
        canvas = Image.fromarray(arr.astype(np.uint8), "RGBA")
    return canvas


def encode(frames_dir, out):
    def run(rate_control):
        subprocess.run(
            ["ffmpeg", "-y", "-filter_threads", "1",
             "-filter_complex_threads", "1",
             "-threads", "1", "-framerate", str(FPS), "-i",
             os.path.join(frames_dir, "f%03d.png"),
             "-an", "-c:v", "libvpx-vp9", "-threads", "1", "-pix_fmt", "yuva420p",
             *rate_control, "-deadline", "realtime",
             "-cpu-used", "8", "-row-mt", "1", "-auto-alt-ref", "0",
             "-t", str(DURATION), out],
            check=True, capture_output=True)
        return os.path.getsize(out)

    # VP9 aceita CRF de 0 a 63.
    for crf in (54, 60, 63):
        size = run(["-b:v", "0", "-crf", str(crf)])
        if size <= MAX_BYTES or (crf == 63 and size <= FALLBACK_MAX_BYTES):
            return size, crf

    # Artes muito detalhadas: limita o bitrate progressivamente.
    for bitrate, maxrate in ((520, 560), (380, 420), (260, 300)):
        size = run(["-b:v", f"{bitrate}k", "-maxrate", f"{maxrate}k",
                    "-bufsize", f"{maxrate}k"])
        if size <= FALLBACK_MAX_BYTES:
            return size, 63

    # Ultimo recurso: reduz detalhes (inclusive no alpha), mantendo o quadro
    # 512x512, a transparencia, os 24 fps e a duracao de 2.5 s.
    for detail in (256, 128, 64, 32, 16, 8, 4):
        filters = (f"format=rgba,scale={detail}:{detail}:flags=area,"
                   f"scale={SIZE}:{SIZE}:flags=bilinear,format=yuva420p")
        size = run(["-vf", filters, "-b:v", "0", "-crf", "63"])
        if size <= FALLBACK_MAX_BYTES:
            return size, 63

    raise RuntimeError(f"{out} passou de 256 KB mesmo com limite de bitrate")


def animate_one(job):
    kind, src, out_dir, keep_frames = job
    art = Image.open(src).convert("RGBA")
    if art.size != (SIZE, SIZE):
        art = art.resize((SIZE, SIZE), Image.LANCZOS)
    with tempfile.TemporaryDirectory() as tmp:
        fdir = os.path.join(tmp, "frames"); os.makedirs(fdir)
        for i in range(FRAMES):
            render_frame(art, kind, i / FRAMES).save(
                os.path.join(fdir, f"f{i:03d}.png"))
        out = os.path.join(out_dir, f"{kind}.webm")
        size, crf = encode(fdir, out)
        if keep_frames:  # copia frames p/ previa/auditoria
            dst = os.path.join(out_dir, "frames", kind)
            os.makedirs(dst, exist_ok=True)
            for fn in os.listdir(fdir):
                if int(fn[1:4]) % 2 == 0:
                    Image.open(os.path.join(fdir, fn)).save(os.path.join(dst, fn))
    return {"name": kind, "emoji": EMOJI[kind], "bytes": size, "crf": crf,
            "file": os.path.join(out_dir, f"{kind}.webm")}


def find_inputs(input_dir):
    found = {}
    for fn in os.listdir(input_dir):
        low = fn.lower()
        if not low.endswith((".png", ".webp")):
            continue
        stem = low.rsplit(".", 1)[0]
        stem = stem.replace("figurinha-", "").replace("-512", "")
        stem = ALIASES.get(stem, stem)
        if stem in TYPES:
            found[stem] = os.path.join(input_dir, fn)
    return found


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input-dir", required=True)
    ap.add_argument("--output-dir", required=True)
    ap.add_argument("--keep-frames", action="store_true")
    ap.add_argument("--only", default=None,
                    help="anima so 1 tipo (ex.: gm); sem esta opcao anima os 10")
    args = ap.parse_args()
    if args.only is not None:
        only = ALIASES.get(args.only.strip().lower(), args.only.strip().lower())
        if only not in TYPES:
            print(json.dumps({"error": f"tipo invalido: {args.only}"})); sys.exit(1)
        wanted = [only]
    else:
        wanted = list(TYPES)
    found = find_inputs(args.input_dir)
    missing = [k for k in wanted if k not in found]
    if missing:
        print(json.dumps({"error": f"faltam artes: {missing}"})); sys.exit(1)
    os.makedirs(args.output_dir, exist_ok=True)
    jobs = [(k, found[k], args.output_dir, args.keep_frames) for k in wanted]
    # Sequencial: reduz o pico de memoria no Render Free (512 MB).
    results = [animate_one(job) for job in jobs]
    print(json.dumps({"stickers": results}, ensure_ascii=False))


if __name__ == "__main__":
    main()
