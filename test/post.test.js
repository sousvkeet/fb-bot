/** The wording of a product post (public/postText.js): prices, discounts, highlights and Telegram's length limits. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CAPTION_LIMIT, HIGHLIGHTS, MESSAGE_LIMIT, buildPost, featureLines, fits, mergeProduct, parsePrice, percentOff, productFields } from '../public/postText.js';

describe('prices', () => {
  test('the number is found however the price is written', () => {
    const cases = { '₹499': 499, '₹1,299.00': 1299, '$19.99': 19.99, '1.299,00 €': 1299, '12,5': 12.5, '1,299': 1299, '1.299': 1299, '19,99 €': 19.99, 'Rs. 4 999': 4999, '£0.99': 0.99, '1,29,999': 129999, '¥1,980': 1980 };
    for (const [text, value] of Object.entries(cases)) assert.equal(parsePrice(text), value, text);
    for (const none of ['', 'free', undefined, null]) assert.equal(parsePrice(none), null, String(none));
  });

  test('the discount is worked out from the two prices, only when it is one', () => {
    assert.equal(percentOff('₹499', '₹999'), 50);
    assert.equal(percentOff('₹1,299.00', '₹1,999.00'), 35);
    assert.equal(percentOff('$19.99', '$24.99'), 20);
    assert.equal(percentOff('₹999', '₹999'), null, 'no saving');
    assert.equal(percentOff('₹999', '₹499'), null, 'the old price is lower');
    assert.equal(percentOff('₹999', ''), null);
    assert.equal(percentOff('', '₹999'), null);
    assert.equal(percentOff('₹0', '₹999'), null, 'free is not a discount to announce');
    assert.equal(percentOff('₹998', '₹999'), null, 'under one percent');
  });
});

describe('highlights', () => {
  test('bullets people paste in front of a line are dropped, and empty lines too', () => {
    assert.deepEqual(featureLines('• Rustproof steel\n- Easy to clean\n  * Dishwasher safe  \n\n✅ Already ticked\n1 year warranty\r\n'), ['Rustproof steel', 'Easy to clean', 'Dishwasher safe', 'Already ticked', '1 year warranty']);
    assert.deepEqual(featureLines(''), []);
    assert.deepEqual(featureLines(undefined), []);
  });
});

describe('the post', () => {
  const full = { title: 'Tenom Garlic Press', price: '₹499', was: '₹999', features: '• Rustproof\n• Easy to clean', link: 'https://www.amazon.in/dp/B084ST6XG2?tag=me-21', note: 'Ends tonight', bold: true };

  test('every part has its place, with a blank line between parts', () => {
    assert.equal(buildPost(full), ['**Tenom Garlic Press**', '💰 ₹499 (was ₹999, 50% off)', '✅ Rustproof\n✅ Easy to clean', '🛒 Buy now: https://www.amazon.in/dp/B084ST6XG2?tag=me-21', 'Ends tonight'].join('\n\n'));
  });

  test('what is left empty is left out, with its line', () => {
    assert.equal(buildPost({}), '');
    assert.equal(buildPost({ title: 'Just a title', bold: false }), 'Just a title');
    assert.equal(buildPost({ price: '₹499' }), '💰 ₹499');
    assert.equal(buildPost({ price: '₹499', was: '₹999' }), '💰 ₹499 (was ₹999, 50% off)');
    assert.equal(buildPost({ price: '₹499', was: 'MRP 400' }), '💰 ₹499 (was MRP 400)', 'no discount is claimed when the old price is lower');
    assert.equal(buildPost({ link: ' https://x.example ' }), '🛒 Buy now: https://x.example');
    assert.equal(buildPost({ ...full, link: '' }).includes('Buy now'), false, 'no link yet, no buy line');
  });

  test('the title is bold only when asked, and can\'t break the markup', () => {
    assert.equal(buildPost({ title: 'Press', bold: true }), '**Press**');
    assert.equal(buildPost({ title: 'Press', bold: false }), 'Press');
    assert.equal(buildPost({ title: '  A **very**\n  good   press ', bold: true }), '**A very good press**', 'stray ** and line breaks are removed');
  });

  test('length is checked against what Telegram accepts', () => {
    assert.equal(fits('x'.repeat(CAPTION_LIMIT)), 'ok');
    assert.equal(fits('x'.repeat(CAPTION_LIMIT + 1)), 'caption', 'a message, but not under a photo');
    assert.equal(fits('x'.repeat(MESSAGE_LIMIT)), 'caption');
    assert.equal(fits('x'.repeat(MESSAGE_LIMIT + 1)), 'message');
    assert.equal([CAPTION_LIMIT, MESSAGE_LIMIT].join(), '1024,4096');
  });
});

describe('filling the post in from a product', () => {
  const product = {
    title: ' Tenom Heavy Duty Garlic Press ',
    price: { display: '₹399.00', was: '₹799.00' },
    features: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
  };
  const empty = { title: '', price: '', was: '', features: '' };

  test('a product gives the title, the prices and the first few key features', () => {
    assert.deepEqual(productFields(product), { title: 'Tenom Heavy Duty Garlic Press', price: '₹399.00', was: '₹799.00', features: 'one\ntwo\nthree\nfour\nfive' });
    assert.equal(featureLines(productFields(product).features).length, HIGHLIGHTS);
    assert.deepEqual(productFields({ title: 'Bare' }), { title: 'Bare', price: '', was: '', features: '' }, 'a product with no price or features still works');
    assert.deepEqual(productFields(null), empty);
  });

  test('empty boxes are filled, and the result reads as a post with a worked-out discount', () => {
    const { values, filled } = mergeProduct(empty, new Set(), product);
    assert.deepEqual(filled, ['title', 'price', 'was', 'features']);
    assert.match(buildPost({ ...values, bold: false }), /^Tenom Heavy Duty Garlic Press\n\n💰 ₹399\.00 \(was ₹799\.00, 50% off\)\n\n✅ one/);
  });

  test('what the person typed is never replaced; the rest is', () => {
    const typed = { title: 'My own title', price: '', was: '', features: '' };
    const { values, filled } = mergeProduct(typed, new Set(['title']), product);
    assert.equal(values.title, 'My own title');
    assert.equal(values.price, '₹399.00');
    assert.deepEqual(filled, ['price', 'was', 'features'], 'the title was left, so it is not reported as filled');

    const all = mergeProduct({ title: 'a', price: 'b', was: 'c', features: 'd' }, new Set(['title', 'price', 'was', 'features']), product);
    assert.deepEqual(all.values, { title: 'a', price: 'b', was: 'c', features: 'd' });
    assert.deepEqual(all.filled, []);
  });

  test('a second product replaces the first one\'s values, including an old price it does not have', () => {
    const first = mergeProduct(empty, new Set(), product).values;
    const second = mergeProduct(first, new Set(), { title: 'Plain mug', price: { display: '₹199.00' }, features: [] });
    assert.deepEqual(second.values, { title: 'Plain mug', price: '₹199.00', was: '', features: '' }, 'no leftover ₹799.00 or highlights from the garlic press');
    assert.deepEqual(second.filled, ['title', 'price']);
  });

  test('the box the person typed in stays theirs even when the other product has nothing for it', () => {
    const { values } = mergeProduct({ title: '', price: '', was: '', features: 'my own points' }, new Set(['features']), { title: 'Mug', features: [] });
    assert.equal(values.features, 'my own points');
  });
});
