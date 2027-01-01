import crypto from "node:crypto";

const WORDS = ("mango river chair cloud tiger lemon pencil garden rocket window candle forest pillow monkey silver bridge " +
    "orange camel kettle ladder marble falcon basket pepper island button violet hammer walnut planet ticket rabbit " +
    "mirror anchor desert bottle carpet dolphin engine feather guitar helmet jacket lantern meadow napkin olive " +
    "parrot quartz saddle tunnel umbrella valley wagon yogurt zebra almond blanket copper drum eagle fountain").split(" ");

// codes are not case sensitive (they never were, the database compared them that way)
export function hashCode(code) {
    return crypto.createHmac("sha256", process.env.ACCESS_CODE_SECRET)
        .update(String(code).trim().toLowerCase())
        .digest("hex");
}

export function generateCode() {
    const words = new Set();
    while (words.size < 3) words.add(WORDS[crypto.randomInt(WORDS.length)]);
    return `${[...words].join("-")}-${crypto.randomInt(10, 100)}`;
}
