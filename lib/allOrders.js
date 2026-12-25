async function loadAllOrders(redis, prefix) {
  const keys = new Set();
  let cursor = '0';
  do {
    const page = await redis.scan(cursor, { MATCH: `${prefix}order:*`, COUNT: 500 });
    cursor = String(page.cursor);
    for (const key of page.keys) keys.add(key);
  } while (cursor !== '0');
  if (!keys.size) return [];
  return (await redis.mGet([...keys])).flatMap((raw) => {
    try { const order = JSON.parse(raw); return order && order.orderId ? [order] : []; } catch { return []; }
  });
}

module.exports = { loadAllOrders };
