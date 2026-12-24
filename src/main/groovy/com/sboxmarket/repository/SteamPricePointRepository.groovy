package com.sboxmarket.repository

import com.sboxmarket.model.SteamPricePoint
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.transaction.annotation.Transactional

interface SteamPricePointRepository extends JpaRepository<SteamPricePoint, Long> {

    /** Oldest first, for the chart and the 30-day change. */
    @Query("SELECT p FROM SteamPricePoint p WHERE p.itemId = :itemId AND p.utcDay >= :fromDay ORDER BY p.utcDay ASC")
    List<SteamPricePoint> findSince(@Param("itemId") Long itemId, @Param("fromDay") Long fromDay)

    @Transactional
    @Modifying(clearAutomatically = true, flushAutomatically = true)
    @Query("DELETE FROM SteamPricePoint p WHERE p.utcDay < :day")
    int deleteBeforeDay(@Param("day") Long day)
}
