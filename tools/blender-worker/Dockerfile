# Isolated offline Blender 5.2 LTS worker for EMAD 3D asset prep & Cycles briefing renders.
# Keeps GPL-3.0 bpy strictly decoupled from EMAD's Go server and .venv-recovery.
FROM ubuntu:24.04

ARG BLENDER_VERSION=5.2.0
ARG BLENDER_MAJOR=5.2
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    xz-utils \
    libxi6 \
    libxxf86vm1 \
    libxfixes3 \
    libxrender1 \
    libgl1 \
    libegl1 \
    libsm6 \
    libxkbcommon0 \
    libfontconfig1 \
    && rm -rf /var/lib/apt/lists/*

# Install official Blender LTS tarball
RUN curl -fsSL "https://download.blender.org/release/Blender${BLENDER_MAJOR}/blender-${BLENDER_VERSION}-linux-x64.tar.xz" \
    -o /tmp/blender.tar.xz \
    && mkdir -p /opt/blender \
    && tar -xf /tmp/blender.tar.xz -C /opt/blender --strip-components=1 \
    && rm -f /tmp/blender.tar.xz

ENV PATH="/opt/blender:${PATH}"
WORKDIR /workspace

ENTRYPOINT ["blender", "--background", "--factory-startup", "--python-exit-code", "1"]
