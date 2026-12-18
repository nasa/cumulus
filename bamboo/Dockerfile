## Dockerfile to create integration/unit test environment
FROM node:22.23.4-bookworm
RUN apt update &&\
    apt install -y netcat-traditional zip jq rsync
RUN apt-get install -y make build-essential libssl-dev zlib1g-dev libbz2-dev \
libreadline-dev libsqlite3-dev wget curl llvm libncurses5-dev libncursesw5-dev \
xz-utils tk-dev libffi-dev liblzma-dev

RUN apt-get update && apt-get install -y postgresql-common \
    && YES=1 /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh \
    && apt-get update && apt-get install -y postgresql-client-17 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /
RUN npm config --global set script-shell /bin/bash
RUN curl --fail --silent --show-error https://mise.run | MISE_INSTALL_PATH=/usr/local/bin/mise sh
ENV PATH="/root/.local/share/mise/shims:${PATH}"
