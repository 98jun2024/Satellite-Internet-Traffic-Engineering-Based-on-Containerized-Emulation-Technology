FROM ubuntu:22.04

# 链路仿真容器基础镜像：自带 ffmpeg + tcpdump + tc(iproute2) + ping
# 容器本身常驻空转，实际的 ffmpeg 由宿主机 server.js 用 docker exec 进来跑
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ffmpeg \
      tcpdump \
      iproute2 \
      iputils-ping \
      traceroute \
      procps \
 && rm -rf /var/lib/apt/lists/*

CMD ["sleep", "infinity"]
