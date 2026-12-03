ARG MIMICWX_IMAGE=local/mimicwx-linux:0.6.1
FROM ${MIMICWX_IMAGE}

RUN apt-get update \
    && apt-get install -y --no-install-recommends imagemagick zbar-tools xdotool python3-dbus \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o wechat -g wechat /home/wechat/Documents /home/wechat/Documents/xwechat_files \
    && sed -i '/^[[:space:]]*chown -R wechat:wechat \/home\/wechat\/\.xwechat\([[:space:]]\|$\)/a mkdir -p /home/wechat/Documents/xwechat_files \&\& chown -R wechat:wechat /home/wechat/Documents 2>/dev/null || true' /usr/local/bin/start.sh \
    && grep -Fxq 'mkdir -p /home/wechat/Documents/xwechat_files && chown -R wechat:wechat /home/wechat/Documents 2>/dev/null || true' /usr/local/bin/start.sh
