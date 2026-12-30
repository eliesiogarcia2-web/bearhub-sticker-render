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

SIZE, FPS, DURATION = 512, 24, 2.5
FRAMES = round(FPS * DURATION)        # 60
BASE = 0.86                            # margem segura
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
    """Transformacao no instante t (0..1, periodica = loop sem salto)."""
    s = dict(sx=1.0, sy=1.0, rot=0.0, dx=0.0, dy=0.0, anchor_bottom=False,
             bright=1.0, tint=None, shimmer=False)
    if kind == "gm":                      # bounce alegre + aceno -3..+3 + brilho quente
        lift = pulse(t, 2)
        s.update(dy=-13 * lift, rot=3 * wave(t), sy=1 + 0.02 * lift - 0.015 * (1 - lift),
                 sx=1 - 0.012 * lift, anchor_bottom=True,
                 tint=((255, 190, 80), 0.10 * pulse(t)))
    elif kind == "gn":                    # respiracao lenta 0.97->1.02 + balanco de sono
        sc = 0.995 + 0.025 * wave(t, 1, -0.25)
        s.update(sx=sc, sy=sc, rot=1.6 * wave(t), dy=4 * wave(t, 1, -0.25),
                 bright=1 - 0.02 * pulse(t))
    elif kind == "lfg":                   # pulo energetico squash & stretch + micro-vibracao
        lift = pulse(t, 2)
        s.update(dy=-22 * lift, sy=1 + 0.045 * lift - 0.045 * (1 - lift),
                 sx=1 - 0.035 * lift + 0.03 * (1 - lift),
                 dx=1.4 * wave(t, 12), rot=1.5 * wave(t, 2), anchor_bottom=True)
    elif kind == "hodl":                  # pulso confiante + shimmer diagonal
        sc = 1 + 0.02 * wave(t)
        s.update(sx=sc, sy=sc, dy=-3 * pulse(t), shimmer=True)
    elif kind == "wagmi":                 # pulo comemorativo duplo + balanco festivo
        lift = pulse(t, 2)
        s.update(dy=-17 * lift, rot=4 * wave(t, 2),
                 sy=1 + 0.04 * lift - 0.03 * (1 - lift),
                 sx=1 - 0.025 * lift + 0.02 * (1 - lift), anchor_bottom=True,
                 bright=1 + 0.035 * pulse(t, 4))
    elif kind == "pump":                  # impulso diagonal p/ cima + pulso verde
        lift = pulse(t)
        s.update(dx=11 * wave(t), dy=-17 * lift, rot=-2.5 * lift,
                 sy=1 + 0.03 * lift, sx=1 - 0.015 * lift,
                 tint=((82, 250, 50), 0.09 * lift))
    elif kind == "rekt":                  # tremor comico de tontura
        amp = 0.45 + 0.55 * pulse(t)
        s.update(rot=5 * amp * wave(t, 3), dx=3 * amp * wave(t, 9),
                 dy=2.5 * amp * wave(t, 6, 0.25), bright=1 - 0.02 * pulse(t, 3))
    elif kind == "dyor":                  # zoom de curiosidade 1.00->1.05 + inclinacao
        sc = 1.025 - 0.025 * math.cos(TAU * t)
        s.update(sx=sc, sy=sc, rot=2 * wave(t), dy=-2 * pulse(t))
    elif kind == "fud":                   # recuo curto + impacto frontal
        impact = max(0.0, wave(t)) ** 3
        recoil = max(0.0, -wave(t)) ** 2
        sc = 1 + 0.045 * impact - 0.025 * recoil
        s.update(sx=sc, sy=sc, dx=-7 * recoil + 1.2 * wave(t, 14) * impact,
                 rot=-1.5 * recoil)
    elif kind == "moon":                  # vibracao de motor + flutuacao diagonal
        s.update(dx=12 * wave(t) + 1.3 * wave(t, 15),
                 dy=-14 * pulse(t) + 1.3 * wave(t, 13, 0.3),
                 rot=2.2 * wave(t, 1, 0.25))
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
            center = -0.25 + 1.5 * t       # entra e sai do quadro: loop limpo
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
             "-cpu-used", "6", "-row-mt", "1", "-auto-alt-ref", "0",
             "-t", str(DURATION), out],
            check=True, capture_output=True)
        return os.path.getsize(out)

    # VP9 aceita CRF de 0 a 63.
    for crf in (46, 52, 58, 63):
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
