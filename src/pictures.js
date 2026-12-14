// Pictures of servers and devices (public/devices/), with small copies in public/devices/thumbs/
// for lists. A server's picture is named after it: /devices/<server name>.png.
export const thumb = (src) => (src ? src.replace(/^\/devices\/(?!thumbs\/)/, '/devices/thumbs/') : null);
export const serverPicture = (server) => (server?.name ? `/devices/thumbs/${server.name}.png` : null);

// <img @error="fallback">: try the full-size picture, then hide the image.
export function fallback(e) {
  const img = e.target;
  const full = img.src.replace('/devices/thumbs/', '/devices/');
  if (img.src !== full && !img.dataset.tried) { img.dataset.tried = '1'; img.src = full; } else img.style.visibility = 'hidden';
}
