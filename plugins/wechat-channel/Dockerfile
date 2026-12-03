ARG MIMICWX_IMAGE=local/mimicwx-linux:0.6.1
FROM ${MIMICWX_IMAGE}

RUN apt-get update \
    && apt-get install -y --no-install-recommends imagemagick zbar-tools \
    && rm -rf /var/lib/apt/lists/*
