/**
 * Venue prices and amounts are decimal strings, and only parseDecimal may
 * turn one into a number: the general conversions go through binary floating
 * point. Ids and timestamps are whole numbers and may use Number().
 */
const WHOLE = /^(id|idText|microtimestamp)$/;
const NUMERIC_CALLS = new Set(["Number", "parseInt", "parseFloat"]);

const nameOf = (node) =>
  node.type === "MemberExpression" ? node.property.name : node.type === "Identifier" ? node.name : undefined;

const venueNumbers = {
  create(context) {
    const check = (node, value) => {
      if (value === undefined || WHOLE.test(nameOf(value) ?? "")) return;
      context.report({
        node,
        message: "Parse a venue decimal string with parseDecimal, never through floating point.",
      });
    };
    return {
      CallExpression(node) {
        const callee = node.callee;
        const object = callee.type === "MemberExpression" ? callee.object.name : undefined;
        if (NUMERIC_CALLS.has(object === "Number" || object === undefined ? (nameOf(callee) ?? "") : "")) {
          check(node, node.arguments[0]);
        }
      },
      UnaryExpression(node) {
        if (node.operator === "+") check(node, node.argument);
      },
    };
  },
};

export default { meta: { name: "price-time" }, rules: { "venue-numbers": venueNumbers } };
