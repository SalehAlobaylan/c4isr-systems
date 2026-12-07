#!/usr/bin/env python3
"""Generate clean studio reference PNGs locally on RTX GPU using segmind/SSD-1B (Apache-2.0).

All model weights stay in HF_HOME (D:\\emad-trellis\\cache\\hf).
"""
from __future__ import annotations

import gc
import json
import os
from pathlib import Path
import sys
import time

os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "max_split_size_mb:256")

import torch
from diffusers import DiffusionPipeline

NEG_PROMPT = (
    "ground shadow, cast shadow, floor, grass, sky, clouds, trees, desert, road, "
    "people, soldiers, watermark, text, logo, blurry, cropped, multiple objects, "
    "cluttered background, dark background, smoke, fire, explosion, wireframe"
)

ASSETS = [
    (
        "tier1_sam",
        4201,
        "3D game asset studio render of a heavy 8x8 military SAM air defense missile launcher truck with four cylindrical missile launch canisters elevated at 45 degrees on the rear bed, matte olive drab and gunmetal finish, isometric 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "radar",
        5102,
        "product studio 3D render of a military Patriot phased-array radar trailer, large flat tilted rectangular olive-green radar antenna panel on a wheeled military trailer chassis, clean industrial detail, 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "one_way_uav",
        4203,
        "3D game asset studio render of a single delta-wing military tactical UAV drone, sleek matte dark charcoal-grey triangular delta wing airframe with sturdy vertical wingtip tail fins and compact nose sensor fairing, 3/4 top-front view, centered, plain white background",
    ),
    (
        "ballistic_missile",
        5104,
        "product studio 3D render of a single tactical ballistic missile rocket standing straight vertically upright, sharp pointed conical nosecone at top, sleek matte dark-grey cylindrical body with orange ring band, four delta tail fins and flat circular rocket exhaust nozzle at bottom, centered, plain white background",
    ),
    (
        "municipal_barrier_clean",
        5105,
        "product studio 3D render of a single precast concrete highway Jersey road barrier wall, tall narrow sloped trapezoidal light-grey concrete traffic divider block with red and white chevron warning stripes painted along the top, isometric 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "cruise_missile",
        6101,
        "product studio 3D render of a military cruise missile, sleek matte grey cylindrical fuselage, swept mid-body wings, rear tail fins, small underbelly jet intake, orange tactical nose band, three-quarter top-front view, centered, soft studio light, plain white background",
    ),
    (
        "interceptor",
        8201,
        "product studio 3D render of a slim military Patriot PAC-3 surface-to-air interceptor missile in elevated 3/4 isometric view, long slender cylindrical matte white-grey rocket body, sharp conical nosecone, four very small compact cruciform steering tail fins at the rear, flat circular nozzle, length to diameter ratio 10 to 1, centered, soft studio light, plain white background",
        "large wings, delta wings, airplane wings, fighter jet, star shape, wide fins, flat 2D",
    ),
    (
        "decoy",
        6103,
        "product studio 3D render of a compact air-launched military RF decoy glider missile, matte pale-yellow and slate-grey slender body with short swept wings and single vertical tail fin, three-quarter top-front view, centered, soft studio light, plain white background",
    ),
    (
        "tier2_shorad",
        6104,
        "product studio 3D render of a military mobile SHORAD air defense 6x6 armored vehicle, olive-green wheeled armored truck with roof turret holding twin missile launcher pods and compact search radar, 3/4 front-left view, centered, soft studio light, plain white background",
    ),
    (
        "tier3_point_defense",
        6105,
        "product studio 3D render of a ground-mounted military C-RAM point defense CIWS turret on an armored base platform, white dome radar radome on top and multi-barrel rotary gatling cannon, olive-grey industrial base, 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "eo_ir",
        6106,
        "product studio 3D render of a ground-based military EO-IR electro-optical sensor mast, rugged olive-grey tripod shelter base with sturdy vertical steel mast topped by a spherical dual-lens optical gimbal camera turret, 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "acoustic",
        7107,
        "product studio 3D render of a single dark-grey military sensor tripod pedestal topped with a flat four-arm cross antenna holding four black spherical acoustic microphone pods, one cohesive unit, 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "civilian_airliner",
        303,
        "3D game asset render of a passenger airplane, Boeing 737, white tubular fuselage, long wide swept wings with two jet engines, tall vertical tailfin, isolated on plain white background",
        "landing gear, wheels, tires, canard, futuristic jet, space shuttle, cropped, runway, clouds, sky",
    ),
    (
        "commercial_vessel",
        8303,
        "3D game asset render of a full length cargo ship seen from above, pointed ship bow at front, navy blue hull with red stripe, stacked cargo containers, white bridge at stern, isolated on plain white background",
        "water, ocean, waves, sea, port, pier, dock, cropped, cut off, rectangular barge",
    ),
    (
        "municipal_barrier_dusty",
        6110,
        "product studio 3D render of a sand-dusted weathered precast concrete highway Jersey road barrier block, dusty beige-grey concrete traffic divider with faded red and white hazard warning stripes along the top edge, isometric 3/4 view, centered, soft studio light, plain white background",
    ),
    (
        "traffic_cone",
        7111,
        "product studio photograph of one classic orange plastic road safety pylon traffic cone, wide flat square black rubber base with wide conical bright orange body tapering smoothly to a blunt open top and two horizontal white reflective stripes, 3/4 view, centered, plain white background",
    ),
    (
        "debris_marker",
        8204,
        "product studio 3D render of a loose natural irregular mound of broken grey concrete rubble chunks, shattered masonry rocks, and twisted dark charred metal fragments piled organically with jagged rocky edges directly on white void, isometric 3/4 view, centered, soft studio light, plain white background",
        "square base, rectangular platform, slab, plinth, pedestal, tile, floor plate, diorama base, tabletop",
    ),
]


def main() -> None:
    out_dir = Path(sys.argv[1] if len(sys.argv) > 1 else "/mnt/c/Users/saleh/Desktop/c4isr-systems/tmp/trellis-upgrade/refs")
    out_dir.mkdir(parents=True, exist_ok=True)
    only = set(sys.argv[2:]) if len(sys.argv) > 2 else None

    t0 = time.time()
    print(f"[ref-gen] Loading segmind/SSD-1B (Apache-2.0) into HF_HOME={os.environ.get('HF_HOME')} ...", flush=True)
    pipe = DiffusionPipeline.from_pretrained(
        "segmind/SSD-1B",
        torch_dtype=torch.float16,
        use_safetensors=True,
        variant="fp16",
    )
    pipe.enable_model_cpu_offload()
    pipe.enable_vae_slicing()
    print(f"[ref-gen] Loaded SSD-1B in {time.time() - t0:.1f}s", flush=True)

    results = []
    for entry in ASSETS:
        role, seed, prompt = entry[:3]
        extra_neg = entry[3] if len(entry) > 3 else ""
        if only and role not in only:
            continue
        t1 = time.time()
        neg = f"{NEG_PROMPT}, {extra_neg}" if extra_neg else NEG_PROMPT
        gen = torch.Generator(device="cpu").manual_seed(seed)
        img = pipe(
            prompt=prompt,
            negative_prompt=neg,
            num_inference_steps=22,
            guidance_scale=8.0,
            width=768,
            height=768,
            generator=gen,
        ).images[0]
        dest = out_dir / f"{role}.png"
        img.save(dest)
        elapsed = time.time() - t1
        print(f"[ref-gen] Generated {role} -> {dest} in {elapsed:.1f}s", flush=True)
        results.append({"role": role, "seed": seed, "path": str(dest), "seconds": round(elapsed, 2)})
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    (out_dir / "manifest-batch2.json").write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"[ref-gen] DONE ({len(results)} images in {time.time() - t0:.1f}s)", flush=True)


if __name__ == "__main__":
    main()
