package com.sboxmarket.util

/** Dollar amounts inside sentences the site sends to people. */
class MoneyText {
    /** 6000.00 -> "$6,000.00". Keeps the value's own number of decimals. */
    static String usd(BigDecimal v) {
        BigDecimal n = v == null ? BigDecimal.ZERO : v   // not ?: , which drops the cents of 0.00
        (n.signum() < 0 ? '-$' : '$') + String.format(Locale.US, "%,.${Math.max(0, n.scale())}f".toString(), n.abs())
    }
}
