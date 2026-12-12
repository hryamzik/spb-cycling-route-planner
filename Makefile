# Saint-Petersburg cycling: local build and preview.
#
#   make run      set up .venv, download OSM data, build the graph, serve on localhost
#   make test     run the router tests on a synthetic street grid (needs node)
#   make update   fetch fresh OSM data and rebuild the graph
#   make clean    remove the built graph;  make distclean  also the venv and OSM data

PYTHON   ?= python3
PORT     ?= 8000
# Saint Petersburg incl. Kronstadt, Peterhof, Pushkin, Kolpino, Sestroretsk
BBOX     ?= 29.40,59.62,30.80,60.25
# Weekly city extract from BBBike (~50 MB). For the CI pipeline see .github/workflows.
OSM_URL  ?= https://download.bbbike.org/osm/bbbike/SanktPetersburg/SanktPetersburg.osm.pbf
OSM_FILE ?= data/osm/spb.osm.pbf

VENV  := .venv
PY    := $(VENV)/bin/python
STAMP := $(VENV)/.installed
GRAPH := site/data/graph.json
ZONES := data/bike_zones.geojson
RESTRICTIONS := data/restricted_zones.geojson

.DEFAULT_GOAL := help
.PHONY: help run serve venv data graph update test clean distclean

help: ## show this help
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-10s %s\n", $$1, $$2}'

run: $(GRAPH) ## build everything that is missing, then serve http://localhost:$(PORT)/
	@echo "→ http://localhost:$(PORT)/  (Ctrl+C to stop)"
	$(PY) -m http.server $(PORT) --bind 127.0.0.1 --directory site

serve: $(STAMP) ## serve the site without rebuilding the graph
	@test -f $(GRAPH) || { echo "No $(GRAPH) yet: run 'make run' or 'make graph' first."; exit 1; }
	@echo "→ http://localhost:$(PORT)/"
	$(PY) -m http.server $(PORT) --bind 127.0.0.1 --directory site

venv: $(STAMP) ## create .venv and install Python dependencies

$(STAMP): requirements.txt
	$(PYTHON) -m venv --clear $(VENV)
	$(PY) -m pip install --quiet --upgrade pip
	$(PY) -m pip install --quiet -r requirements.txt
	@touch $@

data: $(OSM_FILE) ## download the OpenStreetMap extract

$(OSM_FILE):
	@mkdir -p $(dir $@)
	curl -fL --retry 3 --progress-bar -o $@.part "$(OSM_URL)"
	@mv $@.part $@

graph: $(GRAPH) ## build the routing graph

$(GRAPH): $(STAMP) $(OSM_FILE) scripts/build_graph.py $(ZONES) $(RESTRICTIONS)
	@mkdir -p $(dir $@)
	$(PY) scripts/build_graph.py $(OSM_FILE) $@ --zones $(ZONES) --restrictions $(RESTRICTIONS) --bbox $(BBOX)

update: ## re-download OSM data and rebuild the graph
	rm -f $(OSM_FILE)
	$(MAKE) graph

test: $(STAMP) ## run router tests on synthetic data
	@command -v node >/dev/null || { echo "node is required for the tests"; exit 1; }
	@mkdir -p test/out
	$(PY) test/make_fixture.py test/out/fixture.osm
	$(PY) scripts/build_graph.py test/out/fixture.osm test/out/graph.json
	node test/router.test.mjs test/out/graph.json

clean: ## remove the built graph and test output
	rm -rf site/data test/out

distclean: clean ## also remove .venv and downloaded OSM data
	rm -rf $(VENV) data/osm
