FROM alpine:3.20
RUN apk add --no-cache openssh && ssh-keygen -A \
 && adduser -D tunnel && echo 'tunnel:Tunnel-test-1' | chpasswd \
 && sed -i 's/^AllowTcpForwarding.*/AllowTcpForwarding yes/' /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
