// Prosta transformacja operacyjna (OT) dla tekstu.
// Operacja = zamiana fragmentu: { from, to, text } -> usuń [from, to) i wstaw text.
// Plik działa zarówno w przeglądarce (window.OT), jak i w Node (require).
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.OT = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {

    function applyOp(text, op) {
        return text.slice(0, op.from) + op.text + text.slice(op.to);
    }

    // Najmniejsza operacja zamieniająca `before` w `after` (wspólny prefiks/sufiks).
    function diffOp(before, after) {
        if (before === after) return null;

        let start = 0;
        const minLen = Math.min(before.length, after.length);
        while (start < minLen && before.charCodeAt(start) === after.charCodeAt(start)) start++;

        let endBefore = before.length;
        let endAfter = after.length;
        while (
            endBefore > start &&
            endAfter > start &&
            before.charCodeAt(endBefore - 1) === after.charCodeAt(endAfter - 1)
        ) {
            endBefore--;
            endAfter--;
        }

        return { from: start, to: endBefore, text: after.slice(start, endAfter) };
    }

    // Przesuwa pozycję `pos` po wykonaniu operacji `b`.
    // assoc === 'after'  -> przy wstawieniu dokładnie w `pos` pozycja ląduje ZA wstawionym tekstem,
    // assoc === 'before' -> pozycja zostaje PRZED wstawionym tekstem.
    function mapPos(pos, b, assoc) {
        const delta = b.text.length - (b.to - b.from);
        if (pos < b.from) return pos;
        if (pos > b.to) return pos + delta;
        if (b.from === b.to) {
            // czyste wstawienie dokładnie w pos
            return assoc === 'after' ? pos + delta : pos;
        }
        if (pos === b.to) return pos + delta;
        // pozycja wewnątrz usuniętego fragmentu (lub na jego początku)
        return b.from + b.text.length;
    }

    // Przekształca operację `a` tak, by można ją było wykonać PO operacji `b`
    // (obie powstały na tym samym dokumencie).
    // bFirst === true  -> przy remisie (wstawienia w to samo miejsce) tekst z `b` jest pierwszy.
    function transformOp(a, b, bFirst) {
        const assoc = bFirst ? 'after' : 'before';
        const from = mapPos(a.from, b, assoc);
        let to;
        if (a.from === a.to) {
            to = from;
        } else {
            to = Math.max(from, mapPos(a.to, b, 'before'));
        }
        return { from, to, text: a.text };
    }

    function isValidOp(op, length) {
        return (
            op &&
            Number.isInteger(op.from) &&
            Number.isInteger(op.to) &&
            typeof op.text === 'string' &&
            op.from >= 0 &&
            op.from <= op.to &&
            op.to <= length
        );
    }

    return { applyOp, diffOp, mapPos, transformOp, isValidOp };
});
