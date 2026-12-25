"""Isolated offline build-time tool to export DPIRD-DMA/OmniCloudMask to INT8 ONNX.

NOT imported by production EMAD workers (which run strictly on CPU onnxruntime
with zero PyTorch / gdown runtime dependencies).
"""
import argparse
import hashlib
import json
from pathlib import Path


def export_onnx(output_onnx: Path, manifest_path: Path, quantize_int8: bool = True) -> None:
    import torch  # build-time only
    from omnicloudmask.model_utils import load_model_from_weights  # type: ignore

    model = load_model_from_weights()
    model.eval()
    dummy = torch.randn(1, 3, 512, 512, dtype=torch.float32)
    raw_path = output_onnx.with_suffix(".fp32.onnx") if quantize_int8 else output_onnx
    output_onnx.parent.mkdir(parents=True, exist_ok=True)
    torch.onnx.export(
        model,
        dummy,
        str(raw_path),
        input_names=["input"],
        output_names=["logits"],
        dynamic_axes={"input": {2: "height", 3: "width"}, "logits": {2: "height", 3: "width"}},
        opset_version=17,
    )
    if quantize_int8:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        quantize_dynamic(str(raw_path), str(output_onnx), weight_type=QuantType.QInt8)
        raw_path.unlink(missing_ok=True)

    digest = hashlib.sha256(output_onnx.read_bytes()).hexdigest()
    manifest = {
        "schema": "emad.onnx-model-pin.v1",
        "model": "omnicloudmask_s2_hls",
        "quantizedInt8": quantize_int8,
        "path": str(output_onnx),
        "sha256": digest,
        "bytes": output_onnx.stat().st_size,
    }
    manifest_path.write_text(json.dumps(manifest, indent=2, sort_keys=True), encoding="utf-8")
    print(json.dumps(manifest))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=Path("models/omnicloudmask_s2_hls_int8.onnx"))
    parser.add_argument("--manifest", type=Path, default=Path("models/omnicloudmask_s2_hls_int8.manifest.json"))
    parser.add_argument("--fp32", action="store_true")
    args = parser.parse_args()
    export_onnx(args.out, args.manifest, quantize_int8=not args.fp32)


if __name__ == "__main__":
    main()
