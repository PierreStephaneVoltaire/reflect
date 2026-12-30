const form = document.querySelector('form');
const field = form.elements.question;
const spread = document.querySelector('#spread');
const reading = document.querySelector('#reading');
const error = document.querySelector('#error');
const reset = document.querySelector('#reset');
const retry = document.querySelector('#retry');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let draw;

async function post(path, payload) {
  const response = await fetch(path, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!response.ok) throw new Error();
  return response.json();
}

function node(tag, text) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  return el;
}

function cardView({ card, position, orientation, meaning }) {
  const article = node('article');
  const frame = node('div');
  const back = node('img');
  back.src = '/back.jpg';
  back.alt = '';
  const face = node('img');
  face.src = '/cards/' + card.toLowerCase().replaceAll(' ', '-') + '.jpg';
  face.alt = card;
  frame.append(back, face);
  const caption = node('section');
  caption.append(node('p', position), node('h2', card));
  if (orientation === 'reversed') {
    face.className = 'reversed';
    caption.append(node('em', 'Reversed'));
  }
  caption.append(node('p', meaning));
  article.append(frame, caption);
  return article;
}

async function deal() {
  const cards = draw.cards.map(cardView);
  spread.replaceChildren(...cards);
  spread.hidden = false;
  spread.className = cards.length === 5 ? 'cross' : '';
  const loaded = [...spread.querySelectorAll('img')].map(img => img.decode());
  if (!reduced.matches) {
    cards.forEach((card, i) => {
      const box = card.getBoundingClientRect();
      const x = innerWidth / 2 - box.x - box.width / 2;
      loaded.push(card.animate([
        { transform: 'translate(' + x + 'px,-60px) rotate(-8deg)', opacity: 0 },
        { transform: 'none', opacity: 1 }
      ], { duration: 360, delay: i * 150, fill: 'backwards', easing: 'ease-out' }).finished);
    });
  }
  await Promise.all(loaded);
  for (const card of cards) {
    const frame = card.firstChild;
    if (!reduced.matches) {
      await frame.animate([{ transform: 'rotateY(0)' }, { transform: 'rotateY(180deg)' }],
        { duration: 440, easing: 'ease-in-out' }).finished;
    }
    card.classList.add('revealed');
  }
}

async function run() {
  error.hidden = reset.hidden = true;
  form.querySelector('button').disabled = true;
  field.readOnly = true;
  try {
    draw ??= await post('/api/draw', { question: field.value.trim() });
    form.hidden = true;
    const reveal = spread.querySelector('article:last-child.revealed') ? Promise.resolve() : deal();
    const [images, response] = await Promise.allSettled([
      reveal, reading.textContent ? { reading: reading.textContent } : post('/api/interpret', draw)
    ]);
    reading.textContent = response.value?.reading || '';
    if (images.status === 'rejected' || !reading.textContent) throw new Error();
    reading.hidden = false;
    reset.hidden = false;
  } catch {
    error.firstElementChild.textContent = draw ? 'Couldn’t load the reading.' : 'Couldn’t draw cards.';
    error.hidden = false;
    reset.hidden = !draw;
  } finally {
    field.readOnly = false;
    form.querySelector('button').disabled = false;
  }
}

form.onsubmit = event => {
  event.preventDefault();
  if (field.value.trim()) run();
  else field.focus();
};
retry.onclick = run;
reset.onclick = () => {
  draw = null;
  spread.replaceChildren();
  reading.textContent = '';
  reset.hidden = spread.hidden = reading.hidden = error.hidden = true;
  form.reset();
  form.hidden = false;
  window.scrollTo(0, 0);
  field.focus({ preventScroll: true });
};
