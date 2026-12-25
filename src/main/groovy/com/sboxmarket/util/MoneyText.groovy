package com.sboxmarket.util

/** Dollar amounts inside sentences the site sends to people. */
class MoneyText {
    /** 6000.00 -> "$6,000.00". Whole dollars stay whole; 33.5 -> "$33.50". */
    static String usd(BigDecimal v) {
        BigDecimal n = v == null ? BigDecimal.ZERO : v   // not ?: , which drops the cents of 0.00
        if (n.scale() == 1) n = n.setScale(2)
        (n.signum() < 0 ? '-$' : '$') + String.format(Locale.US, "%,.${Math.max(0, n.scale())}f".toString(), n.abs())
    }
}
