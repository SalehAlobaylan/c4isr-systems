#!/usr/bin/env bash
set -euo pipefail

# Installs Microsoft TRELLIS (MIT) inside the dedicated WSL2 distro whose ext4.vhdx
# resides on D:\emad-trellis\wsl, keeping all Hugging Face / Torch / pip caches on D:\emad-trellis\.

DATA_ROOT="${EMAD_TRELLIS_DATA_ROOT:-/mnt/d/emad-trellis}"
ENV_PREFIX="/opt/trellis-env"
REPO_DIR="/opt/TRELLIS"
MAMBA_BIN="/opt/bin/micromamba"

mkdir -p "$DATA_ROOT/cache/hf" "$DATA_ROOT/cache/torch" "$DATA_ROOT/cache/pip" "$DATA_ROOT/cache/mamba" "$DATA_ROOT/cache/u2net" "$DATA_ROOT/cache/xdg" "$DATA_ROOT/jobs" "$DATA_ROOT/tmp"
mkdir -p /opt/bin /opt

export HF_HOME="$DATA_ROOT/cache/hf"
export TORCH_HOME="$DATA_ROOT/cache/torch"
export PIP_CACHE_DIR="$DATA_ROOT/cache/pip"
export CONDA_PKGS_DIRS="$DATA_ROOT/cache/mamba"
export U2NET_HOME="$DATA_ROOT/cache/u2net"
export XDG_CACHE_HOME="$DATA_ROOT/cache/xdg"
export TMPDIR="$DATA_ROOT/tmp"

echo "=== [1/6] System build essentials ==="
if ! command -v ninja >/dev/null 2>&1 || ! command -v cmake >/dev/null 2>&1 || ! dpkg -s libusb-1.0-0 >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq || true
  apt-get install -y -qq --no-install-recommends \
    curl bzip2 ca-certificates git build-essential ninja-build cmake \
    libgl1 libglib2.0-0 libegl1 libgles2 libgomp1 libusb-1.0-0 libxrender1 libx11-6
fi

echo "=== [2/6] Install micromamba ==="
if [ ! -x "$MAMBA_BIN" ]; then
  curl -Ls https://micro.mamba.pm/api/micromamba/linux-64/latest | tar -xj -C /opt/bin --strip-components=1 bin/micromamba
  chmod +x "$MAMBA_BIN"
fi

echo "=== [3/6] Create Python 3.10 + CUDA 12.4 + GCC 11 environment ==="
if [ ! -d "$ENV_PREFIX" ]; then
  "$MAMBA_BIN" create -y -p "$ENV_PREFIX" -c conda-forge -c nvidia \
    python=3.10 \
    cuda-toolkit=12.4 \
    gcc_linux-64=11 \
    gxx_linux-64=11 \
    ninja
fi

export PATH="$ENV_PREFIX/bin:$PATH"
export CUDA_HOME="$ENV_PREFIX"
export CC="$ENV_PREFIX/bin/x86_64-conda-linux-gnu-gcc"
export CXX="$ENV_PREFIX/bin/x86_64-conda-linux-gnu-g++"
export CPATH="$ENV_PREFIX/targets/x86_64-linux/include:${CPATH:-}"
export CPLUS_INCLUDE_PATH="$ENV_PREFIX/targets/x86_64-linux/include:${CPLUS_INCLUDE_PATH:-}"
export LIBRARY_PATH="$ENV_PREFIX/targets/x86_64-linux/lib:${LIBRARY_PATH:-}"
export LD_LIBRARY_PATH="$ENV_PREFIX/targets/x86_64-linux/lib:$ENV_PREFIX/lib:${LD_LIBRARY_PATH:-}"
export TORCH_CUDA_ARCH_LIST="8.9"
export MAX_JOBS=4

echo "=== [4/6] Install PyTorch 2.4.1+cu124, xformers, spconv, kaolin ==="
if ! python -c "import torch, xformers, spconv, kaolin" 2>/dev/null; then
  python -m pip install --upgrade pip wheel setuptools
  python -m pip install "numpy==1.26.4"
  python -m pip install \
    torch==2.4.1 torchvision==0.19.1 xformers==0.0.28.post1 \
    --index-url https://download.pytorch.org/whl/cu124
  python -m pip install spconv-cu120
  python -m pip install kaolin==0.17.0 -f https://nvidia-kaolin.s3.us-east-2.amazonaws.com/torch-2.4.1_cu124.html || \
    python -m pip install --no-deps kaolin==0.17.0 -f https://nvidia-kaolin.s3.us-east-2.amazonaws.com/torch-2.4.0_cu124.html
fi

echo "=== [5/6] Clone Microsoft TRELLIS & install dependencies + CUDA extensions ==="
if [ ! -d "$REPO_DIR/.git" ]; then
  git clone --recurse-submodules https://github.com/microsoft/TRELLIS.git "$REPO_DIR"
fi

if ! python -c "import trimesh, rembg, utils3d, xatlas, pyvista, open3d" 2>/dev/null; then
  python -m pip install \
    "numpy==1.26.4" "opencv-python-headless==4.10.0.84" "plyfile==1.0.3" \
    "transformers==4.46.3" "huggingface_hub==0.27.1" "diffusers==0.31.0" "accelerate==1.1.1" \
    pillow imageio imageio-ffmpeg tqdm easydict scipy ninja packaging \
    rembg onnxruntime trimesh open3d xatlas pyvista pymeshfix igraph \
    safetensors einops timm kornia lpips \
    "git+https://github.com/EasternJournalist/utils3d.git@9a4eb15e4021b67b12c460c7057d642626897ec8"
fi

# Build nvdiffrast, diffoctreerast, and mip-splatting diff-gaussian-rasterization for sm_89
mkdir -p /tmp/trellis-ext
if ! python -c "import nvdiffrast" 2>/dev/null; then
  rm -rf /tmp/trellis-ext/nvdiffrast
  git clone --depth 1 https://github.com/NVlabs/nvdiffrast.git /tmp/trellis-ext/nvdiffrast
  python -m pip install --no-build-isolation /tmp/trellis-ext/nvdiffrast
fi

if ! python -c "import diffoctreerast" 2>/dev/null; then
  rm -rf /tmp/trellis-ext/diffoctreerast
  git clone --recurse-submodules --depth 1 https://github.com/JeffreyXiang/diffoctreerast.git /tmp/trellis-ext/diffoctreerast
  python -m pip install --no-build-isolation /tmp/trellis-ext/diffoctreerast
fi

if ! python -c "import diff_gaussian_rasterization" 2>/dev/null; then
  rm -rf /tmp/trellis-ext/mip-splatting
  git clone --depth 1 https://github.com/autonomousvision/mip-splatting.git /tmp/trellis-ext/mip-splatting
  python -m pip install --no-build-isolation /tmp/trellis-ext/mip-splatting/submodules/diff-gaussian-rasterization
fi
rm -rf /tmp/trellis-ext

echo "=== [6/6] Verify GPU + TRELLIS imports ==="
python -c "import torch, xformers, kaolin, nvdiffrast, diffoctreerast, diff_gaussian_rasterization, spconv; print('CUDA:', torch.cuda.is_available(), torch.cuda.get_device_name(0))"
echo "TRELLIS setup complete on D:\\emad-trellis!"
