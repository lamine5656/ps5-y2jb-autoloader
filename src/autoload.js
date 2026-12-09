// Direct payload loader (L92 silent build)
// Sends HyperHEN.elf straight to elfldr on 127.0.0.1:9021.
// No autoload.txt, no unified autoloader ELF, no second stage.

const HYPERHEN_NAME = "HyperHEN.elf";
const ELFLDR_PORT = 9021;
const LOADER_WAIT_TRIES = 200; // 200 x 25ms = up to 5s
const CONNECT_RETRIES = 3;
// Hold time before YouTube is closed: elfldr needs it to spawn HyperHEN.
const KILL_DELAY_AFTER_SEND_MS = 2500;
const KILL_DELAY_ON_FAIL_MS = 500;

function sceNetHtons(hostshort) {
  return ((hostshort & 0xff) << 8) | ((hostshort >> 8) & 0xff);
}

function file_exists(path) {
  const path_addr = alloc_string(path);
  const stat_buf = malloc(0x200n);
  const ret = syscall(SYSCALL.stat, path_addr, stat_buf);
  return ret === 0n;
}

function read_file_to_buffer(path) {
  const path_addr = alloc_string(path);
  const stat_buf = malloc(0x200n);
  if (syscall(SYSCALL.stat, path_addr, stat_buf) !== 0n) {
    throw new Error("read_file_to_buffer: stat failed for " + path);
  }
  const file_size = Number(read64(stat_buf + 72n));
  if (file_size <= 0) {
    throw new Error("read_file_to_buffer: invalid file size " + file_size);
  }

  const fd = syscall(SYSCALL.open, path_addr, O_RDONLY, 0n);
  if (fd < 0n) {
    throw new Error("read_file_to_buffer: open failed for " + path + " fd: " + toHex(fd));
  }

  const file_buffer = malloc(BigInt(file_size));

  try {
    let total_bytes_read = 0n;
    while (total_bytes_read < BigInt(file_size)) {
      const bytes_read = syscall(SYSCALL.read, fd, file_buffer + total_bytes_read, BigInt(file_size) - total_bytes_read);
      if (bytes_read <= 0n) {
        throw new Error(`read_file_to_buffer: read failed at ${total_bytes_read}/${file_size}: ${toHex(bytes_read)}`);
      }
      total_bytes_read += bytes_read;
    }
  } finally {
    syscall(SYSCALL.close, fd);
  }

  return { buffer: file_buffer, size: file_size };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function find_file(filename) {
  const search = [
    "/mnt/sandbox/" + TITLE_ID + "_000/download0/cache/splash_screen/aHR0cHM6Ly93d3cueW91dHViZS5jb20vdHY=/",
    "/mnt/sandbox/" + TITLE_ID + "_001/download0/cache/splash_screen/aHR0cHM6Ly93d3cueW91dHViZS5jb20vdHY=/",
    "/mnt/sandbox/" + TITLE_ID + "_002/download0/cache/splash_screen/aHR0cHM6Ly93d3cueW91dHViZS5jb20vdHY=/",
  ];
  for (const dir of search) {
    const path = dir + filename;
    if (file_exists(path)) {
      return path;
    }
  }
  return null;
}

// Where HyperHEN.elf can live: Y2JB cache (update package), /data, then USB.
function hyperhen_dirs() {
  const dirs = [
    "/data/ps5_autoloader",
    "/data",
  ];
  for (let i = 0; i <= 7; i++) {
    const usb = "/mnt/usb" + i;
    if (!file_exists(usb)) continue;
    dirs.push(usb);
    dirs.push(usb + "/ps5_autoloader");
  }
  return dirs;
}

function find_hyperhen() {
  const cached = find_file(HYPERHEN_NAME);
  if (cached) return cached;
  for (const dir of hyperhen_dirs()) {
    const path = dir + "/" + HYPERHEN_NAME;
    if (file_exists(path)) return path;
  }
  return null;
}

function make_sockaddr() {
  const sa = malloc(16n);
  write8(sa + 0n, 16n);
  write8(sa + 1n, AF_INET);
  write16(sa + 2n, BigInt(sceNetHtons(ELFLDR_PORT)));
  write8(sa + 4n, 127n);
  write8(sa + 5n, 0n);
  write8(sa + 6n, 0n);
  write8(sa + 7n, 1n);
  return sa;
}

// Wait for elfldr to accept a connection, then write the whole ELF in the
// same connected socket. No extra ELF, no config file, one round trip.
async function start_autoload() {
  const payload_path = find_hyperhen();
  if (!payload_path) {
    await log("[-] " + HYPERHEN_NAME + " not found");
    return;
  }

  let payload;
  try {
    payload = read_file_to_buffer(payload_path);
  } catch (e) {
    await log("[-] Could not read " + payload_path + ": " + e.message);
    return;
  }

  const enable = malloc(4n);
  write32(enable, 1n);
  const sa = make_sockaddr();
  const total = BigInt(payload.size);
  let sent_ok = false;

  for (let attempt = 0; attempt < LOADER_WAIT_TRIES; attempt++) {
    const sockfd = syscall(SYSCALL.socket, AF_INET, SOCK_STREAM, 0n);
    if (sockfd < 0n) break;

    syscall(SYSCALL.setsockopt, sockfd, SOL_SOCKET, SO_REUSEADDR, enable, 4n);
    const connect_ret = syscall(SYSCALL.connect, sockfd, sa, 16n);
    if (connect_ret !== 0n) {
      syscall(SYSCALL.close, sockfd);
      await sleep(25);
      continue;
    }

    let sent = 0n;
    let ok = true;
    while (sent < total) {
      const w = syscall(SYSCALL.write, sockfd, payload.buffer + sent, total - sent);
      if (w <= 0n) {
        ok = false;
        break;
      }
      sent += w;
    }
    syscall(SYSCALL.close, sockfd);

    if (ok && sent === total) {
      sent_ok = true;
      break;
    }

    // Partial send: retry the whole file on a fresh socket.
    for (let i = 1; i < CONNECT_RETRIES && !sent_ok; i++) {
      await sleep(100);
      const fd2 = syscall(SYSCALL.socket, AF_INET, SOCK_STREAM, 0n);
      if (fd2 < 0n) break;
      syscall(SYSCALL.setsockopt, fd2, SOL_SOCKET, SO_REUSEADDR, enable, 4n);
      if (syscall(SYSCALL.connect, fd2, sa, 16n) !== 0n) {
        syscall(SYSCALL.close, fd2);
        continue;
      }
      let off = 0n;
      let good = true;
      while (off < total) {
        const w = syscall(SYSCALL.write, fd2, payload.buffer + off, total - off);
        if (w <= 0n) {
          good = false;
          break;
        }
        off += w;
      }
      syscall(SYSCALL.close, fd2);
      if (good && off === total) sent_ok = true;
    }
    break;
  }

  if (sent_ok) {
    await log("[+] Loaded " + payload_path);
  } else {
    await log("[-] Could not send " + HYPERHEN_NAME + " to elfldr");
  }

  // HyperHEN runs in its own process but YouTube stays in front, so the screen
  // stays black until the app closes. Close it now, as the old flow did.
  // kill_youtube() sleeps first, so elfldr still has time to start the payload.
  await kill_youtube(sent_ok ? KILL_DELAY_AFTER_SEND_MS : KILL_DELAY_ON_FAIL_MS);
}
