/**
 * Venue prices and amounts are decimal strings, and only parseDecimal may
 * turn one into a number: the general conversions go through binary floating
 * point, whether called or handed to something that calls them. The venue's
 * own numeric twins of those strings, `price` and `amount`, are floats already.
 * Ids and timestamps are whole numbers and may use Number().
 */
const WHOLE = /^(id|idText|microtimestamp)$/;
const NUMERIC = new Set(["Number", "parseInt", "parseFloat"]);
const FLOAT_FIELDS = new Set(["price", "amount"]);

const nameOf = (node) =>
  node.type === "MemberExpression" ? node.property.name : node.type === "Identifier" ? node.name : undefined;

/** Number, parseInt or parseFloat, bare or as a property of Number. */
const isConversion = (node) => {
  if (node.type === "MemberExpression" && node.object.name !== "Number") return false;
  return NUMERIC.has(nameOf(node) ?? "");
};

const venueNumbers = {
  create(context) {
    const report = (node) =>
      context.report({
        node,
        message: "Parse a venue decimal string with parseDecimal, never through floating point.",
      });
    const check = (node, value) => {
      if (value !== undefined && !WHOLE.test(nameOf(value) ?? "")) report(node);
    };
    return {
      CallExpression(node) {
        if (isConversion(node.callee)) check(node, node.arguments[0]);
        for (const argument of node.arguments) if (isConversion(argument)) report(argument);
      },
      MemberExpression(node) {
        const name = node.computed ? node.property.value : node.property.name;
        if (FLOAT_FIELDS.has(name)) report(node);
      },
      ObjectPattern(node) {
        for (const p of node.properties) if (FLOAT_FIELDS.has(p.key?.name)) report(p);
      },
      UnaryExpression(node) {
        if (node.operator === "+") check(node, node.argument);
      },
    };
  },
};

export default { meta: { name: "price-time" }, rules: { "venue-numbers": venueNumbers } };
