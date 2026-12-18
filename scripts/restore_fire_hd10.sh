#!/usr/bin/env zsh
# Auto-generated rollback script to re-enable any packages disabled on this Fire HD 10
set -u
echo "Restoring disabled packages and animations..."
adb shell settings put global window_animation_scale 1
adb shell settings put global transition_animation_scale 1
adb shell settings put global animator_duration_scale 1
adb shell pm enable --user 0 com.amazon.tahoe
adb shell pm enable --user 0 com.amazon.comms.kids
adb shell pm enable --user 0 com.amazon.cloud9.kids
adb shell pm enable --user 0 com.amazon.dee.app
adb shell pm enable --user 0 com.amazon.alexa.multimodal.gemini
adb shell pm enable --user 0 amazon.speech.sim
adb shell pm enable --user 0 amazon.speech.davs.davcservice
adb shell pm enable --user 0 com.amazon.redstone
adb shell pm enable --user 0 com.amazon.windowshop
adb shell pm enable --user 0 com.amazon.avod
adb shell pm enable --user 0 com.amazon.mp3
adb shell pm enable --user 0 com.amazon.photos
adb shell pm enable --user 0 com.amazon.kindle
adb shell pm enable --user 0 com.audible.application.kindle
adb shell pm enable --user 0 com.amazon.ags.app
adb shell pm enable --user 0 com.amazon.imdb.tv.mobile.app
adb shell pm enable --user 0 com.amazon.weather
adb shell pm enable --user 0 com.amazon.android.marketplace
adb shell pm enable --user 0 com.kingsoft.office.amz
adb shell pm enable --user 0 com.amazon.firespotlight
adb shell pm enable --user 0 com.amazon.sneakpeek
adb shell pm enable --user 0 com.amazon.kor.demo
adb shell pm enable --user 0 com.amazon.dp.contacts
adb shell pm enable --user 0 com.amazon.dp.fbcontacts
adb shell pm enable --user 0 com.android.email
adb shell pm enable --user 0 com.amazon.tv.ottssocompanionapp
adb shell pm enable --user 0 com.amazon.kindle.unifiedSearch
adb shell pm enable --user 0 com.amazon.kindle.starsight
adb shell pm enable --user 0 com.amazon.hedwig
adb shell pm enable --user 0 com.amazon.bioscope
adb shell pm enable --user 0 com.amazon.whisperplay.contracts
adb shell pm enable --user 0 com.amazon.device.backup
adb shell pm enable --user 0 com.amazon.device.sale.service
adb shell pm enable --user 0 com.amazon.advertisingidsettings
adb shell pm enable --user 0 com.amazon.hybridadidservice
adb shell pm enable --user 0 com.amazon.shpm
adb shell pm enable --user 0 com.amazon.tcomm.jackson
adb shell pm enable --user 0 com.amazon.communication.discovery
adb shell pm enable --user 0 jp.co.omronsoft.iwnnime.mlaz
adb shell pm enable --user 0 jp.co.omronsoft.iwnnime.languagepack.kokr_az
adb shell pm enable --user 0 jp.co.omronsoft.iwnnime.languagepack.zhcn_az
adb shell pm enable --user 0 jp.co.omronsoft.iwnnime.languagepack.zhtw_az
adb shell pm enable --user 0 com.amazon.client.metrics.api
adb shell pm enable --user 0 com.amazon.dp.logger
adb shell pm enable --user 0 com.amazon.recess
adb shell pm enable --user 0 com.amazon.wirelessmetrics.service
adb shell pm enable --user 0 com.amazon.connectivitydiag
adb shell pm enable --user 0 com.amazon.media.session.monitor
adb shell pm enable --user 0 com.amazon.aca
adb shell cmd appops set com.amazon.venezia RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.venezia RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.client.metrics RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.client.metrics RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.device.metrics RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.device.metrics RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.device.logmanager RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.device.logmanager RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.device.crashmanager RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.device.crashmanager RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.whisperlink.core.android RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.whisperlink.core.android RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.whisperlink.activityview.android RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.whisperlink.activityview.android RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.csapp RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.csapp RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.tcomm RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.tcomm RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.tcomm.client RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.tcomm.client RUN_ANY_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.kindle.kso RUN_IN_BACKGROUND allow
adb shell cmd appops set com.amazon.kindle.kso RUN_ANY_IN_BACKGROUND allow
