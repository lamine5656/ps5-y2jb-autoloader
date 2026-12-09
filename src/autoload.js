// Direct payload loader (L92 fast build)
// Sends a file URI to elfldr on 127.0.0.1:9021 and lets elfldr read
// HyperHEN.elf itself. No ELF transfer from this app, no autoload.txt.
//
// With "?pipe=0" elfldr keeps no extra handle on the socket, so the moment it
// closes the connection the payload has been spawned. We close YouTube right
// then: no fixed wait, no black screen to clear by hand.

const HYPERHEN_NAME = "HyperHEN.elf";
const ELFLDR_PORT = 9021;
const CONNECT_WAIT_TRIES = 100; // 100 x 20ms = up to 2s
const CONNECT_WAIT_SLEEP_MS = 20;
const SPAWN_WAIT_TRIES = 300; // 300 x 5ms = up to 1.5s
const SPAWN_WAIT_SLEEP_MS = 5;
// Fallback only (elfldr could not read the file path): whole ELF over the socket.
const FALLBACK_KILL_DELAY_MS = 2500;
const FAIL_KILL_DELAY_MS = 300;
const MSG_DONTWAIT = 0x80n;
const RET_ERR = 0xffffffffffffffffn;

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
  if (fd === RET_ERR) {
    throw new Error("read_file_to_buffer: open failed for " + path);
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
  const base = "/download0/cache/splash_screen/aHR0cHM6Ly93d3cueW91dHViZS5jb20vdHY=";
  const search = [
    "/mnt/sandbox/" + TITLE_ID + "_000" + base + "/",
    "/mnt/sandbox/" + TITLE_ID + "_001" + base + "/",
    "/mnt/sandbox/" + TITLE_ID + "_002" + base + "/",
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

async function connect_elfldr(enable, sa) {
  for (let i = 0; i < CONNECT_WAIT_TRIES; i++) {
    const fd = syscall(SYSCALL.socket, AF_INET, SOCK_STREAM, 0n);
    if (fd === RET_ERR) return RET_ERR;
    syscall(SYSCALL.setsockopt, fd, SOL_SOCKET, SO_REUSEADDR, enable, 4n);
    if (syscall(SYSCALL.connect, fd, sa, 16n) === 0n) return fd;
    syscall(SYSCALL.close, fd);
    await sleep(CONNECT_WAIT_SLEEP_MS);
  }
  return RET_ERR;
}

function send_all(fd, addr, len) {
  let sent = 0n;
  while (sent < len) {
    const w = syscall(SYSCALL.write, fd, addr + sent, len - sent);
    if (w === RET_ERR || w === 0n) return false;
    sent += w;
  }
  return true;
}

// Fast path: send ~70 bytes instead of 6.6 MB, then wait for elfldr's close.
async function load_via_uri(payload_path) {
  const enable = malloc(4n);
  write32(enable, 1n);
  const sa = make_sockaddr();

  const fd = await connect_elfldr(enable, sa);
  if (fd === RET_ERR) return false;

  const uri = "file:" + payload_path + "?pipe=0\n";
  const uri_addr = alloc_string(uri);
  let spawned = false;

  if (send_all(fd, uri_addr, BigInt(uri.length))) {
    const rbuf = malloc(64n);
    for (let i = 0; i < SPAWN_WAIT_TRIES; i++) {
      const n = syscall(SYSCALL.recvfrom, fd, rbuf, 64n, MSG_DONTWAIT, 0n, 0n);
      if (n === 0n) {
        spawned = true; // elfldr closed the socket: HyperHEN is spawned
        break;
      }
      if (n !== RET_ERR) break; // elfldr sent an error text
      await sleep(SPAWN_WAIT_SLEEP_MS);
    }
  }

  syscall(SYSCALL.close, fd);
  return spawned;
}

// Fallback: elfldr could not open the path itself, so push the ELF bytes.
async function send_elf_file(payload_path) {
  let payload;
  try {
    payload = read_file_to_buffer(payload_path);
  } catch (e) {
    await log("[-] Could not read " + payload_path + ": " + e.message);
    return false;
  }

  const enable = malloc(4n);
  write32(enable, 1n);
  const sa = make_sockaddr();
  const total = BigInt(payload.size);

  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = await connect_elfldr(enable, sa);
    if (fd === RET_ERR) return false;
    const ok = send_all(fd, payload.buffer, total);
    syscall(SYSCALL.close, fd);
    if (ok) return true;
    await sleep(50);
  }
  return false;
}

// elfldr may run with the YouTube sandbox as its root. In that case the same
// file has a shorter path, starting at the mount point inside the sandbox.
function uri_candidates(payload_path) {
  const list = [payload_path];
  const m = payload_path.match(/^\/mnt\/sandbox\/[^\/]+\//);
  if (m) list.push(payload_path.slice(m[0].length - 1));
  return list;
}

async function start_autoload() {
  const payload_path = find_hyperhen();
  if (!payload_path) {
    await log("[-] " + HYPERHEN_NAME + " not found");
    await kill_youtube(FAIL_KILL_DELAY_MS);
    return;
  }

  for (const candidate of uri_candidates(payload_path)) {
    if (await load_via_uri(candidate)) {
      await log("[+] Loaded " + candidate);
      await kill_youtube(0); // payload spawned: leave the app at once
      return;
    }
  }

  const sent = await send_elf_file(payload_path);
  await log(sent ? "[+] Loaded " + payload_path : "[-] Could not send " + HYPERHEN_NAME);
  await kill_youtube(sent ? FALLBACK_KILL_DELAY_MS : FAIL_KILL_DELAY_MS);
}
