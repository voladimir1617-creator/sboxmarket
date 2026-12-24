package com.sboxmarket.config

import org.springframework.boot.autoconfigure.transaction.TransactionManagerCustomizers
import org.springframework.beans.factory.ObjectProvider
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.transaction.PlatformTransactionManager

/** Replaces Boot's default JpaTransactionManager; see {@link PooledTransactionManager}. */
@Configuration
class TransactionManagerConfig {

    @Bean
    PlatformTransactionManager transactionManager(ObjectProvider<TransactionManagerCustomizers> customizers) {
        def tm = new PooledTransactionManager()
        customizers.ifAvailable { it.customize(tm) }
        tm
    }
}
