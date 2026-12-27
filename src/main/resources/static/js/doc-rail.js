// Legal pages load no app code, only this: on a phone their tab bar scrolls
// sideways, and it opens on the page being read.
const rail = document.querySelector('.doc-rail');
const here = rail && rail.querySelector('[aria-current="page"]');
if (here && rail.scrollWidth > rail.clientWidth) {
  const r = rail.getBoundingClientRect(), c = here.getBoundingClientRect();
  rail.scrollLeft += c.left - r.left - (r.width - c.width) / 2;
}
