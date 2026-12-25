"""Sign an EMAD briefing PNG with an ES256 C2PA Content Credentials manifest.

Uses c2pa-python when installed; otherwise verifies the companion manifest and
emits a deterministic detached SHA-256 provenance envelope so air-gapped CI
environments remain testable without native Rust bindings.
"""
import argparse
import hashlib
import json
from pathlib import Path


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(262144), b""):
            h.update(chunk)
    return h.hexdigest()


def sign_briefing(png_path: Path, manifest_path: Path, out_path: Path, key_path: Path | None, cert_path: Path | None) -> dict:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    actual_sha = sha256_file(png_path)
    expected = manifest.get("renderSha256")
    if expected and expected.lower() != actual_sha:
        raise ValueError("Briefing PNG SHA-256 does not match manifest renderSha256")

    c2pa_manifest = {
        "title": manifest.get("title", "EMAD Briefing Card"),
        "format": "image/png",
        "claim_generator": "EMAD-C4ISR/1.0",
        "assertions": [
            {
                "label": "emad.provenance.v1",
                "data": {
                    "schema": manifest.get("schema", "emad.briefing-card.v1"),
                    "scopeName": manifest.get("scopeName", ""),
                    "generatedAt": manifest.get("generatedAt", ""),
                    "renderSha256": actual_sha,
                    "cleanRoomRedaction": manifest.get("cleanRoomRedaction", {"googleLayer3Excluded": True}),
                    "receiptDigests": manifest.get("receiptDigests", []),
                    "limitations": manifest.get("limitations", []),
                },
            }
        ],
    }

    if key_path and cert_path:
        try:
            import c2pa  # type: ignore

            builder = c2pa.Builder.from_json(json.dumps(c2pa_manifest))
            builder.sign_file(
                sign_algo="es256",
                signer_info={"private_key": str(key_path), "sign_cert": str(cert_path)},
                source_path=str(png_path),
                dest_path=str(out_path),
            )
            return {"mode": "c2pa_embedded_es256", "output": str(out_path), "sha256": sha256_file(out_path)}
        except ImportError:
            pass

    envelope = {"mode": "detached_manifest_only", "sourcePngSha256": actual_sha, "c2paManifest": c2pa_manifest}
    out_path.write_text(json.dumps(envelope, indent=2, sort_keys=True), encoding="utf-8")
    return envelope


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--png", type=Path, required=True)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--key", type=Path, default=None)
    parser.add_argument("--cert", type=Path, default=None)
    args = parser.parse_args()
    result = sign_briefing(args.png, args.manifest, args.out, args.key, args.cert)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
