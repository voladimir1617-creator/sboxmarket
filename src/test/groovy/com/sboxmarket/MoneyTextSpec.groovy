package com.sboxmarket

import com.sboxmarket.util.MoneyText
import spock.lang.Specification
import spock.lang.Unroll

class MoneyTextSpec extends Specification {
    @Unroll
    def "#amount reads #text"() {
        expect:
        MoneyText.usd(amount) == text

        where:
        amount                       || text
        new BigDecimal('6000.00')    || '$6,000.00'
        new BigDecimal('5000')       || '$5,000'
        new BigDecimal('33.5')       || '$33.50'
        new BigDecimal('1234567.89') || '$1,234,567.89'
        new BigDecimal('0.05')       || '$0.05'
        new BigDecimal('-1500.00')   || '-$1,500.00'
        new BigDecimal('0.00')       || '$0.00'
        null                         || '$0'
    }
}
